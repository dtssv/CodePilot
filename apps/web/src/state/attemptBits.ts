// Display summary for one provider-attempt row. Both the transcript divider
// and the trajectory panel render the same facts, so the phrasing lives here
// once — `failureKind` stays a raw enum token (it is a technical classifier,
// not prose), while the outcome and the counters read as localized text.
import type { Event } from "@codepilot/core";

import { t } from "../i18n.js";

type AttemptEvent = Extract<Event, { type: "attempt" }>;

const OUTCOME_KEYS: Record<string, string> = {
  retry: "attempt outcome retry",
  sealed: "attempt outcome sealed",
  aborted: "attempt outcome aborted",
  error: "attempt outcome error",
};

const SHRINK_KEYS: Record<string, string> = {
  payload: "payload shrink",
  overflow: "overflow shrink",
};

export function attemptSummaryBits(a: AttemptEvent): string[] {
  const outcome = OUTCOME_KEYS[a.outcome] ? t(OUTCOME_KEYS[a.outcome]!) : a.outcome;
  return [
    t("attempt $1: $2").replace("$1", String(a.attemptIndex + 1)).replace("$2", outcome),
    a.failureKind,
    a.sealedToolCalls !== undefined
      ? t("$1 tool(s) kept").replace("$1", String(a.sealedToolCalls))
      : undefined,
    a.shrinkStep ? (SHRINK_KEYS[a.shrinkStep] ? t(SHRINK_KEYS[a.shrinkStep]!) : a.shrinkStep) : undefined,
  ].filter((x): x is string => x !== undefined);
}
