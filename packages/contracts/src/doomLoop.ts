// Repetition-spiral detection tuning: exact-repeat and rotating-batch
// thresholds plus re-read spiral detection for the doom-loop guard.

export interface DoomLoopConfig {
  /** Exact-repetition count at which a call is WARNED (default 3). */
  warnAt?: number | undefined;
  /** Exact-repetition count at which a call is REFUSED (default 4). */
  refuseAt?: number | undefined;
  /** Sliding window size for rotating-batch detection (default 6). */
  seqWindow?: number | undefined;
  /** Overlap count within the window that trips a rotating loop (default 4). */
  seqRepeat?: number | undefined;
  /** Whether a tripped rotating-batch loop (layer 2) REFUSES the call (default
   * true) or only WARNS. The counterpart of `refuseAt: 0` for layer 2. */
  seqRefuse?: boolean | undefined;
  /** Overlapping re-read count for `read_file` that WARNS (default 3). */
  pathWarnAt?: number | undefined;
  /** Window-overlap fraction counting as a re-read spiral (default 0.6). */
  pathOverlap?: number | undefined;
  /** Tool names or `tool::glob` patterns excluded from layer 1/2 counting. */
  exclude?: string[] | undefined;
}

/** A gateway access token. The hash is what authentication compares. */

/** Convergence / no-progress thresholds. Every field is optional; an unset
 * field falls back to the built-in constant. See `CodepilotConfig.convergence`. */
export interface ConvergenceConfig {
  /** Soft convergence ceiling (same as `convergenceCap`; 0 disables it). */
  cap?: number | undefined;
  /** Turns of slack between where wind-down starts and the hard break. */
  hardSlack?: number | undefined;
  /** No-durable-progress turn count that triggers the soft nudge (default 5). */
  noProgressSoft?: number | undefined;
  /** …the stronger nudge (default 8). */
  noProgressStrong?: number | undefined;
  /** …the tool lock + honest handoff (default 0 = off). Opt-in soft land. */
  noProgressLock?: number | undefined;
  /** Exploration soft nudge (default 8). */
  noExplorationSoft?: number | undefined;
  /** …the stronger exploration nudge (default 12). */
  noExplorationStrong?: number | undefined;
  /** …exploration tool lock (default 0 = off). Opt-in soft land. */
  noExplorationLock?: number | undefined;
  /** Turns before the ceiling at which the "turns left" nudge fires (default 2). */
  remainingNudgeAt?: number | undefined;
}
