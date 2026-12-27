/**
 * Unified user language for session lifecycle states. One canonical
 * phrasing per state, consumed by every client — the same fork/resume/
 * background-completion reads identically in TUI/Web/Desktop, and no client
 * improvises its own copy (or leaks raw session ids) for the same fact.
 *
 * Copy here is English-canonical shared text: engine-adjacent state copy is
 * consistency-critical, so clients render it verbatim rather than passing it
 * through per-client localization (which would reintroduce divergence).
 */

/** Session forked at a user message — the session switches into the copy. */
export function forkNoticeCopy(): string {
  return "Created a new session.";
}

/** Session cloned at its end — the session switches into the copy. */
export function cloneNoticeCopy(): string {
  return "Cloned — switching to the copy.";
}

/** Resume phrasing: one verb family across every resume path. The workspace
 * name is user-meaningful; raw session ids are not, so they never appear. */
/** Durable persist cannot continue: a failed append left the log unrestorable. */
export function sessionPersistHaltCopy(): string {
  return "This session stopped writing because a failed append could not be rolled back. Reopen the session after repairing the log.";
}

export function resumeNoticeCopy(opts: { kind: "picked" | "reconnect"; cwd?: string | undefined }): string {
  if (opts.kind === "reconnect") return "Resumed — session restored after reconnect.";
  const folder = opts.cwd ? (opts.cwd.replace(/\/+$/, "").split("/").pop() ?? opts.cwd) : undefined;
  return folder ? `Resumed · ${folder}` : "Resumed.";
}

/** Label for engine-emitted system notice kinds — exhaustive over the kinds
 * the session emits, so no client falls through to inventing its own. */
export function noticeKindLabel(noticeKind: string): string {
  switch (noticeKind) {
    case "background_subagent_completion":
      return "Background sub-agent";
    case "background_job_completion":
      return "Background job";
    case "sandbox_escalation_verdict":
      return "Sandbox permission request";
    case "project_trust":
      return "Project trust";
    case "session_persist_halted":
      return "Session log halted";
    default:
      return "System notice";
  }
}

/** Compaction row title: the canonical label for what happened to context.
 * A micro-fold is lossless archiving (large results swapped for retrievable
 * stubs) and must never wear the lossy "compacted" framing; a budget reset
 * starts a fresh window; anything else is a real summary compaction. */
export function compactionTitle(opts: { foldKind?: "summary" | "micro-fold" | undefined; budgetReset: boolean }): string {
  if (opts.foldKind === "micro-fold") return "Archived large results";
  return opts.budgetReset ? "Context budget reset" : "Context compacted";
}

/** Compaction annotation: the same fact in two lengths — `long` for clients
 * with inline room, `short` for chip-width layouts. Clients pick per layout
 * but never invent their own wording for the same state. */
export function compactionAnnotation(opts: { kind: "budget-reset" | "hard-trim-fallback"; form: "long" | "short" }): string {
  if (opts.kind === "budget-reset") {
    return opts.form === "long" ? "older context is outside this fresh window" : "fresh window";
  }
  return opts.form === "long" ? "summary failed; older context was cut without a handoff" : "hard-trim fallback";
}
