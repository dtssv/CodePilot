/**
 * CLI exit-code table — the single definition every entry point consumes.
 *
 * The table is a programming contract: scripts and CI chain on these codes,
 * so assignments are stable. New terminal conditions get new codes; existing
 * meanings never change.
 *
 * | code | name               | meaning                                                        |
 * |------|--------------------|----------------------------------------------------------------|
 * |   0  | OK                 | run completed                                                  |
 * |   1  | ERROR              | runtime error not covered by a narrower code                   |
 * |   2  | USAGE              | CLI misuse: bad flags, missing args, invalid values            |
 * |   3  | BUDGET_EXHAUSTED   | run truncated by the session cost/token budget policy          |
 * |   4  | PERMISSION_DENIED  | run produced nothing because permission policy blocked it      |
 * |   5  | MODEL_ERROR        | terminal failure originated at the provider/model layer        |
 * | 130  | INTERRUPTED        | terminated by SIGINT (128+2, shell-reported; no handler needed)|
 *
 * Semantics notes:
 * - BUDGET_EXHAUSTED fires whenever the durable `budget_exceeded` frame is
 *   present, even when partial output exists: the run was truncated by policy
 *   and the objective is not known to be met.
 * - PERMISSION_DENIED is deliberately narrow: headless denials are per-tool
 *   and the model often works around them, so the code applies only when the
 *   run produced no assistant output at all and at least one denial is on
 *   record. A run that reports "I could not write the file" in prose is a
 *   completed run (exit 0), not a blocked one.
 * - MODEL_ERROR requires evidence the failure is provider-originated: a
 *   `failureKind` annotation on any attempt, or the terminal error text
 *   classifying under the provider failure taxonomy.
 * - Precedence when several apply: budget > model > permission > generic.
 *   The truncating policy is the most actionable signal for automation; a
 *   provider death explains more than the denials it may have caused.
 */

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_BUDGET_EXHAUSTED = 3;
export const EXIT_PERMISSION_DENIED = 4;
export const EXIT_MODEL_ERROR = 5;
export const EXIT_INTERRUPTED = 130;

export interface ClassifyFrames {
  budgetExceeded: boolean;
  providerFailure: boolean;
  permissionDenied: boolean;
  producedOutput: boolean;
  /** The run ended in failure (threw, or terminal error events with no output). */
  failed: boolean;
}

/**
 * Classify a finished one-shot run into the exit-code table from structured
 * evidence only — never message-string scraping. Callers extract the frame
 * facts from the event stream they already hold.
 */
export function classifyRunExitCode(frames: ClassifyFrames): number {
  if (frames.budgetExceeded) return EXIT_BUDGET_EXHAUSTED;
  // Provider failureKind is gated on failure: recovered mid-run retries carry
  // the annotation too, and a run that recovered is a success.
  if (frames.failed && frames.providerFailure) return EXIT_MODEL_ERROR;
  // Permission blocking is NOT gated on failure: the blocked run's signature
  // is precisely a vacuously clean completion — denied tools, empty answer.
  if (!frames.producedOutput && frames.permissionDenied) return EXIT_PERMISSION_DENIED;
  if (frames.failed) return EXIT_ERROR;
  return EXIT_OK;
}

/** Map a terminal stopReason onto the exit-code table. Frame classification
 * still applies when the loop did not record a reason. */
export function classifyStopReasonExit(stopReason: string | undefined, frames: ClassifyFrames): number {
  switch (stopReason) {
    case "completed":
      return classifyRunExitCode(frames);
    case "user_stop":
      return EXIT_INTERRUPTED;
    case "turn_budget":
    case "cost_budget":
    case "token_budget":
      return EXIT_BUDGET_EXHAUSTED;
    case "content_policy":
    case "certificate":
    case "retry_exhausted":
      return EXIT_MODEL_ERROR;
    case "error":
      return classifyRunExitCode({ ...frames, failed: true });
    default:
      return classifyRunExitCode(frames);
  }
}

/**
 * Extract the classification facts from a run's event stream. Purely
 * structural: reads the durable frames (`budget_exceeded`, `attempt`,
 * `permission_decision`) and the assistant-output facts — no message
 * scraping, so the extraction cannot drift from the wire contract.
 */
export function extractExitFrames(events: readonly unknown[], input: { failed: boolean }): ClassifyFrames {
  let budgetExceeded = false;
  let providerFailure = false;
  let permissionDenied = false;
  let producedOutput = false;
  for (const e of events) {
    if (typeof e !== "object" || e === null) continue;
    const type = (e as { type?: unknown | undefined }).type;
    if (type === "budget_exceeded") budgetExceeded = true;
    else if (type === "attempt") {
      if ((e as { failureKind?: unknown | undefined }).failureKind !== undefined) providerFailure = true;
    } else if (type === "permission_decision") {
      if ((e as { decision?: unknown | undefined }).decision === "deny") permissionDenied = true;
    } else if (type === "message") {
      const m = e as {
        role?: unknown | undefined;
        content?: unknown | undefined;
      };
      if (m.role === "assistant" && Array.isArray(m.content)) {
        for (const b of m.content) {
          const block = b as {
            type?: unknown | undefined;
            text?: unknown | undefined;
          };
          if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") {
            producedOutput = true;
            break;
          }
        }
      }
    }
  }
  return {
    budgetExceeded,
    providerFailure,
    permissionDenied,
    producedOutput,
    failed: input.failed,
  };
}
