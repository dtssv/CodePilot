// Construction/validation for durable provider-attempt diagnostics.

import { z } from "zod";
import type { Event } from "@codepilot/contracts/events.js";
import type { RequestUsage } from "./streamAccounting.js";

const UsageSchema = z
  .object({
    input: z.number().finite().nonnegative(),
    output: z.number().finite().nonnegative(),
    cacheRead: z.number().finite().nonnegative().optional(),
    cacheWrite: z.number().finite().nonnegative().optional(),
  })
  .strict();

const attemptEventSchema = z
  .object({
    type: z.literal("attempt"),
    turn: z.number().int().nonnegative(),
    attemptIndex: z.number().int().nonnegative(),
    outcome: z.enum(["retry", "sealed", "aborted", "error"]),
    failureKind: z.enum(["payload_too_large", "media_limit", "context_overflow", "invalid_reasoning", "content_policy", "transient", "fatal"]).optional(),
    finishReason: z.string().optional(),
    sealedToolCalls: z.number().int().nonnegative().optional(),
    shrinkStep: z.enum(["payload", "overflow", "media"]).optional(),
    usage: UsageSchema.optional(),
    ts: z.number().finite(),
  })
  .strict();

type AttemptEventInput = Omit<z.input<typeof attemptEventSchema>, "type" | "ts"> & {
  ts?: number | undefined;
};

/** Validate the durable shape at the emission boundary. The input has no raw
 * error-message field at all: provider errors can quote request material, and
 * session persistence deliberately does not redact control events wholesale. */
function buildAttemptEvent(input: AttemptEventInput): Extract<Event, { type: "attempt" }> {
  const parsed = attemptEventSchema.parse({
    type: "attempt",
    ...input,
    ts: input.ts ?? Date.now(),
  });
  return parsed as Extract<Event, { type: "attempt" }>;
}

/** Per-request usage in the attempt schema, absent when the provider reported none. */
function usageForAttempt(usage: RequestUsage): Extract<Event, { type: "attempt" }>["usage"] {
  if (usage.input === 0 && usage.output === 0 && usage.cacheRead === 0 && usage.cacheWrite === 0) {
    return undefined;
  }
  return {
    input: usage.input,
    output: usage.output,
    ...(usage.cacheRead ? { cacheRead: usage.cacheRead } : {}),
    ...(usage.cacheWrite ? { cacheWrite: usage.cacheWrite } : {}),
  };
}

export type AttemptOutcome = Extract<Event, { type: "attempt" }>["outcome"];
export type AttemptExtra = Partial<Pick<Extract<Event, { type: "attempt" }>, "failureKind" | "sealedToolCalls" | "shrinkStep">>;

/** Attempt-event emitter bound to one streaming attempt: resolves the
 * per-attempt usage projection and swallows emission failures (the attempt
 * row is diagnostic, never worth failing the turn over). */
export function makeAttemptEmitter(
  emit: (e: Event) => Promise<void>,
  turn: number,
  attempt: number,
  streamed: {
    usage: Parameters<typeof usageForAttempt>[0];
    finishReasonObserved: boolean;
  },
  finishReason: string,
): (outcome: AttemptOutcome, extra?: AttemptExtra) => Promise<void> {
  return async (outcome, extra = {}) => {
    const usage = usageForAttempt(streamed.usage);
    await emit(
      buildAttemptEvent({
        turn,
        attemptIndex: attempt,
        outcome,
        ...(streamed.finishReasonObserved ? { finishReason } : {}),
        ...(usage ? { usage } : {}),
        ...extra,
      }),
    ).catch(() => undefined);
  };
}
