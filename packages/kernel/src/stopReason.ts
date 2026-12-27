/** Terminal outcomes of a run. Defined once so display, execution, and
 * headless exit mapping cannot drift. */
export const TERMINAL_STOP_REASONS = [
  "completed",
  "user_stop",
  "error",
  "content_policy",
  "certificate",
  "retry_exhausted",
  "turn_budget",
  "cost_budget",
  "token_budget",
] as const;

export type StopReason = (typeof TERMINAL_STOP_REASONS)[number];
