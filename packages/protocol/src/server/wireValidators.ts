// Structural wire validators: real validation for payloads whose full zod
// schemas would duplicate core's entire type taxonomy. Input-direction
// validators are strict (tag membership / required fields / primitive types);
// output-direction validators are diagnostic structural checks. The event tag
// set is pinned against core's union by test/eventTagDrift.test.ts — drift
// fails loudly instead of silently re-widening the boundary.

/** Event type tags mirrored from core's Event union (types/events.ts). */
export const KNOWN_EVENT_TAGS: ReadonlySet<string> = new Set([
  "activity", "attempt", "bash_output", "branch", "branch_summary", "budget_exceeded", "compaction", "compaction_diagnostic",
  "content_replacement", "context_edit", "degeneration", "doom_loop",
  "edit_delta", "error", "extension_audit", "file_ledger", "followup", "goal_progress",
  "goal_request", "goal_status", "hook_execution", "hook_rewrite",
  "interrupted_run", "label", "message", "message_delta", "mode",
  "mode_request", "model", "net_proxy", "permission_decision", "permission_mode", "pin", "plan", "plugin_ui", "policy_verdict",
  "provider_capability_degraded", "provider_failover", "request", "request_input", "retry", "rewind", "status",
  "stop_continue", "subagent", "system_notice", "team_message", "tool_call",
  "tool_activation", "tool_invocation", "tool_result", "tool_started", "tool_surface",
  "token_budget_reset", "turn_budget", "undo_boundary", "usage", "user_bash", "user_bash_output", "browser_direct",
  "workspace_files",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Input-strict: object with a known event type tag. */
export function isWireEvent(v: unknown): boolean {
  return isPlainObject(v) && typeof v.type === "string" && KNOWN_EVENT_TAGS.has(v.type);
}

/** Input-strict: usage accounting with numeric input/output. */
export function isWireUsageInfo(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (typeof v.input !== "number" || typeof v.output !== "number") return false;
  for (const k of ["cacheRead", "cacheWrite", "costUSD"] as const) {
    if (v[k] !== undefined && typeof v[k] !== "number") return false;
  }
  return true;
}

/** Input-strict: question specs with id/question strings and shaped options. */
export function isWireQuestionSpecs(v: unknown): boolean {
  if (!Array.isArray(v)) return false;
  return v.every((q) => {
    if (!isPlainObject(q)) return false;
    if (typeof q.id !== "string" || typeof q.question !== "string") return false;
    if (q.header !== undefined && typeof q.header !== "string") return false;
    if (q.warning !== undefined && typeof q.warning !== "string") return false;
    if (q.multiSelect !== undefined && typeof q.multiSelect !== "boolean") return false;
    if (q.options !== undefined) {
      if (!Array.isArray(q.options)) return false;
      if (!q.options.every((o) => isPlainObject(o) && typeof o.label === "string")) return false;
    }
    return true;
  });
}

/** Diagnostic structural: non-empty plain object (output direction). */
export function isWireObject(v: unknown): boolean {
  return isPlainObject(v) && Object.keys(v).length > 0;
}

/** Diagnostic structural: array of non-empty plain objects. */
function isWireObjectArray(v: unknown): boolean {
  return Array.isArray(v) && v.every(isWireObject);
}
