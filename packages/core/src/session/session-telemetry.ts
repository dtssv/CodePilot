// Session telemetry: wraps each `Session.prompt` in a "codepilot.prompt" span
// (no-op without OTEL), wired as the agent's parentSpan so provider streams and
// tool calls become child spans; ended in the prompt's finally block.

import { getTracer, traceIdForTurn } from "@codepilot/telemetry/telemetry.js";
import type { Span } from "@codepilot/telemetry/telemetry.js";

/** Handle for an in-flight prompt span. `undefined` when telemetry is off. */
export type PromptSpan = Span | undefined;

/** Start a "codepilot.prompt" span. Returns undefined when the tracer is
 * disabled so callers can cheaply skip span bookkeeping. */
export function startPromptSpan(
  sessionId: string,
  promptLength: number,
  turnSeq?: number
): PromptSpan {
  const tracer = getTracer();
  const ordinal = turnSeq ?? 0;
  const turnId = `${sessionId}:turn${ordinal}`;
  return tracer.enabled
    ? tracer.startSpan("codepilot.prompt", {
        traceId: traceIdForTurn(sessionId, ordinal),
        attributes: {
          "codepilot.session_id": sessionId,
          "codepilot.turn_id": turnId,
          "codepilot.prompt_length": promptLength,
          "codepilot.turn_seq": ordinal,
        },
      })
    : undefined;
}

/** End a prompt span started by `startPromptSpan` (no-op when undefined). */
export function endPromptSpan(span: PromptSpan): void {
  if (span) getTracer().end(span);
}
