// Construction/validation for durable provider-attempt diagnostics.

import { z } from "zod";
import type { Event } from "../../types.js";
import type { RequestUsage } from "./streamAccounting.js";

const UsageSchema = z
  .object({
    input: z.number().finite().nonnegative(),
    output: z.number().finite().nonnegative(),
    cacheRead: z.number().finite().nonnegative().optional(),
    cacheWrite: z.number().finite().nonnegative().optional(),
  })
  .strict();

export const attemptEventSchema = z
  .object({
    type: z.literal("attempt"),
    turn: z.number().int().nonnegative(),
    attemptIndex: z.number().int().nonnegative(),
    outcome: z.enum(["retry", "sealed", "aborted", "error"]),
    failureKind: z.enum(["payload_too_large", "context_overflow", "transient", "fatal"]).optional(),
    finishReason: z.string().optional(),
    sealedToolCalls: z.number().int().nonnegative().optional(),
    shrinkStep: z.enum(["payload", "overflow"]).optional(),
    usage: UsageSchema.optional(),
    ts: z.number().finite(),
  })
  .strict();

export type AttemptEventInput = Omit<z.input<typeof attemptEventSchema>, "type" | "ts"> & {
  ts?: number;
};

/** Validate the durable shape at the emission boundary. The input has no raw
 * error-message field at all: provider errors can quote request material, and
 * session persistence deliberately does not redact control events wholesale. */
export function buildAttemptEvent(
  input: AttemptEventInput,
): Extract<Event, { type: "attempt" }> {
  const parsed = attemptEventSchema.parse({
    type: "attempt",
    ...input,
    ts: input.ts ?? Date.now(),
  });
  return parsed as Extract<Event, { type: "attempt" }>;
}

/** Per-request usage in the attempt schema, absent when the provider reported none. */
export function usageForAttempt(
  usage: RequestUsage,
): Extract<Event, { type: "attempt" }>["usage"] {
  if (
    usage.input === 0 &&
    usage.output === 0 &&
    usage.cacheRead === 0 &&
    usage.cacheWrite === 0
  ) {
    return undefined;
  }
  return {
    input: usage.input,
    output: usage.output,
    ...(usage.cacheRead ? { cacheRead: usage.cacheRead } : {}),
    ...(usage.cacheWrite ? { cacheWrite: usage.cacheWrite } : {}),
  };
}
