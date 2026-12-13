/** Reasoning/extended-thinking effort levels as a pure contract: the open,
 * forward-compatible level set plus the UI choice shapes. Resolution of which
 * levels a model actually exposes is capability logic and lives in config/. */

export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Every level, ascending. Used by budget tables and UI pickers. */
export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** UI levels: `off` clears effort; others map 1:1 to {@link ReasoningEffort}. */
export type ReasoningEffortChoice = "off" | ReasoningEffort;

/** `off` + every level. The tuple form is what `z.enum` needs. */
export const REASONING_EFFORT_CHOICES = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ReasoningEffortChoice[];

/** Levels only (no `off`), as a `z.enum`-friendly tuple. */
export const REASONING_EFFORTS_NO_OFF = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ReasoningEffort[];

/** Optional override from provider `modelCapabilities[model]`. */
export type ReasoningEffortCaps = {
  reasoningEffortChoices?: readonly ReasoningEffortChoice[];
};
