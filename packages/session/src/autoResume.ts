// Unattended crash auto-resume: gate evaluation and the fixed continuation
// copy. The daemon boot sweep seals crashed sessions to idle; when the
// operator opts in (sessions.resumeOnRestart), eligible sessions are
// re-entered without any human present. The gate is pure and total — every
// input combination yields an explicit admit or a named refusal, so the
// wiring layer never makes policy decisions of its own.

import type { PermissionMode } from "@codepilot/contracts/modes.js";

/** Fixed continuation copy. Delivered as a systemContinue — provider-visible
 * but not a fabricated user bubble: inventing a user turn would put words in
 * the operator's mouth, while a bare system notice never reaches the model.
 * The durable system_notice emitted alongside is the transcript-visible
 * evidence that the resume happened. */
export const AUTO_RESUME_COPY = "The server restarted while you were working. Continue from where you left off without repeating completed work.";

/** Permission modes in which nothing ever waits on a human: resuming
 * unattended cannot strand the run on an unanswered approval. `ask` and
 * `auto-edit` are excluded — auto-edit still prompts for non-edit actions,
 * and a queued approval with nobody present is worse than no resume at all. */
export const UNATTENDED_SAFE_PERMISSION_MODES: readonly PermissionMode[] = ["auto", "dont-ask", "yolo"];

export interface AutoResumeGateInput {
  /** sessions.resumeOnRestart — the operator opt-in. */
  resumeOnRestart: boolean | undefined;
  /** Effective permission mode of the crashed session. */
  permissionMode: PermissionMode | undefined;
  /** Crash-loop guard verdict from the seal pass (same fingerprint sealed
   * repeatedly inside the guard window). */
  restartLimited: boolean | undefined;
}

export type AutoResumeVerdict =
  | { ok: true }
  | {
      ok: false;
      reason: "opted-out" | "restart-limited" | "mode-needs-human" | "mode-unknown";
    };

/** Total gate: every refusal names its cause so the transcript notice and the
 * boot log can say exactly why a session was left sealed. */
export function autoResumeVerdict(input: AutoResumeGateInput): AutoResumeVerdict {
  if (input.resumeOnRestart !== true) return { ok: false, reason: "opted-out" };
  if (input.restartLimited === true) return { ok: false, reason: "restart-limited" };
  if (!input.permissionMode) return { ok: false, reason: "mode-unknown" };
  if (!UNATTENDED_SAFE_PERMISSION_MODES.includes(input.permissionMode)) {
    return { ok: false, reason: "mode-needs-human" };
  }
  return { ok: true };
}

/** The session's effective permission mode at crash time, recovered from the
 * transcript: the last persisted permission-mode change wins, falling back to
 * the config default the session would have loaded with. Mode events are the
 * durable record of live switches; without one, the session never left its
 * configured posture. */
export function effectivePermissionModeFromEvents(
  events: ReadonlyArray<{ type: string; mode?: string | undefined }>,
  configDefault: PermissionMode | undefined,
): PermissionMode | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "permission_mode" && e.mode) return e.mode as PermissionMode;
  }
  return configDefault;
}
