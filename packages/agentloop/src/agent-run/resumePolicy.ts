// Resume-ladder decisions for text-only turn endings. Extracted verbatim from
// runAgent: the bounded counters and the exact check order — truncation →
// empty-stop → pseudo-tool → plan-soft → pending-steer — decide whether a
// turn that produced no tool calls re-enters the loop with a provider-only
// nudge, continues silently, or ends the run. Pure decision logic; the caller
// performs the transcript effects (resumedText accumulation, nudge seeding).

import {
  MAX_TRUNCATION_RESUMES,
  MAX_EMPTY_STOP_RESUMES,
  MAX_PLAN_SOFT_RESUMES,
  MAX_PSEUDO_TOOL_RESUMES,
  TRUNCATION_RESUME,
  EMPTY_STOP_RESUME,
  PLAN_SOFT_RESUME,
  PSEUDO_TOOL_CALL_RESUME,
} from "../agent-resume.js";

type TextOnlyDecision =
  | { kind: "resume"; nudge: string; cause: "truncation" | "empty_stop" | "pseudo_tool" | "plan_soft" }
  | { kind: "continue" }
  | { kind: "final" };

export class ResumeLadder {
  /** Consecutive length-capped replies resumed by continuation. */
  truncatedInARow = 0;
  /** Bounded auto-continues for empty successful stops after tool use. */
  private emptyStopResumes = 0;
  /** Soft continues while the plan is still open. */
  private planSoftResumes = 0;
  /** Bounded nudges for tool calls written as text markup. */
  private pseudoToolResumes = 0;

  /** Update the truncation streak for this turn's finish reason. */
  noteTruncated(truncated: boolean): void {
    this.truncatedInARow = truncated ? this.truncatedInARow + 1 : 0;
  }

  /** Whether a truncation resume is still within budget this turn. */
  mayResumeTruncation(): boolean {
    return this.truncatedInARow <= MAX_TRUNCATION_RESUMES;
  }

  /** Decide the fate of a text-only turn (zero tool calls), in the exact
   * order the inline ladder used. Pure: no transcript effects here. */
  decideTextOnlyEnd(args: {
    sawError: string | null;
    trimmed: string;
    sawToolCalls: boolean;
    lockToolsThisTurn: boolean;
    planUnfinished: boolean;
    waitingForUser: boolean;
    pseudoToolCall: boolean;
    steerPending: boolean;
    /** Length-capped replies already consumed the bounded continuation ladder. */
    truncationExhausted?: boolean;
  }): TextOnlyDecision {
    // A length-capped empty reply is not an ordinary empty stop: once the
    // truncation ladder is exhausted, falling into the empty-stop ladder would
    // re-enter the same failure mode under a different budget name.
    if (args.truncationExhausted) return { kind: "final" };
    // Empty successful stop: clean finish but no visible text — either a
    // missing closing summary after tools or a zero-content completion.
    if (
      !args.sawError &&
      args.trimmed === "" &&
      this.emptyStopResumes < MAX_EMPTY_STOP_RESUMES
    ) {
      this.emptyStopResumes++;
      return { kind: "resume", nudge: EMPTY_STOP_RESUME, cause: "empty_stop" };
    }

    // The model wrote a tool call as text markup instead of making a real
    // one (nothing executed). Nudge it back to the structured channel.
    if (
      !args.sawError &&
      this.pseudoToolResumes < MAX_PSEUDO_TOOL_RESUMES &&
      args.pseudoToolCall
    ) {
      this.pseudoToolResumes++;
      return { kind: "resume", nudge: PSEUDO_TOOL_CALL_RESUME, cause: "pseudo_tool" };
    }

    // Unfinished plan + text-only (not asking the user, tools still allowed):
    // soft-continue — do not end the turn while steps remain.
    // Skip when tools are locked (budget handoff): model cannot resume work.
    if (
      args.sawToolCalls &&
      !args.sawError &&
      !args.lockToolsThisTurn &&
      this.planSoftResumes < MAX_PLAN_SOFT_RESUMES &&
      args.planUnfinished &&
      !args.waitingForUser
    ) {
      this.planSoftResumes++;
      return { kind: "resume", nudge: PLAN_SOFT_RESUME, cause: "plan_soft" };
    }

    // A user correction arrived while this text-only turn was finishing —
    // keep the run alive so the turn-top drain injects it.
    if (!args.sawError && args.steerPending) {
      return { kind: "continue" };
    }

    return { kind: "final" };
  }
}

export { TRUNCATION_RESUME };
