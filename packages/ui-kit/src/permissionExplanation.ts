/**
 * Shared permission-trigger explanation: renders the server-computed
 * decision provenance as one user-language line. Every client (TUI, web,
 * desktop) renders the same sentence for the same cause — the copy lives
 * here exactly once, so a client never invents its own phrasing or, worse,
 * parses the English reason string.
 *
 * Returns null for causes the surrounding card already explains well enough
 * (the caller decides what to show then) — a null never means "hidden",
 * only "nothing to add".
 */

import type { PolicyProvenance, PermissionRuleScope } from "@codepilot/contracts/permissions.js";

const SCOPE_EXPLANATION: Record<PermissionRuleScope, { label: string; consequence: string }> = {
  policy: { label: "your organization's policy", consequence: "set by your administrator" },
  user: { label: "user-config", consequence: "applies in all projects" },
  project: { label: "project-config", consequence: "applies in this project" },
  session: { label: "session", consequence: "applies until this session ends" },
};

const FLOOR_LINES: Record<string, string> = {
  "sensitive-path": "asked because the target is a sensitive path",
  "git-metadata": "asked because the target is inside repository metadata",
  "git-config": "asked because the command would change repository configuration",
  "sensitive-read": "asked because the read target may contain secrets",
  "system-root": "asked because the target is a system root",
  "dangerous-command": "asked because the command is destructive or hard to reverse",
};

/** Render the English trigger line for a decision cause, or null when the
 * cause is the plain default ("no rule covers this") which the card's own
 * reason already states. */
export function permissionTriggerLine(provenance: PolicyProvenance): string | null {
  const kind = provenance.kind;
  if (
    kind === "ask-rule" ||
    kind === "deny-rule" ||
    kind === "allow-rule"
  ) {
    const verb = kind === "deny-rule" ? "denied" : kind === "allow-rule" ? "allowed" : "asked";
    const rule = provenance.detail ?? "";
    if (provenance.ruleScope) {
      const scope = SCOPE_EXPLANATION[provenance.ruleScope];
      // A managed-policy rule is not the user's own setting and cannot be
      // edited away — it reads as a requirement, with the rule as an appendix.
      if (provenance.ruleScope === "policy") {
        return `${verb === "asked" ? "required" : verb} by ${scope.label} — rule "${rule}"`;
      }
      return `${verb} by ${scope.label} rule "${rule}" (${scope.consequence})`;
    }
    return `${verb} by rule "${rule}"`;
  }
  if (kind === "sensitive-floor") {
    return FLOOR_LINES[provenance.detail ?? ""] ?? "asked because the target hits a protected floor";
  }
  if (kind === "workspace-boundary") {
    return "asked because the target is outside the workspace boundary";
  }
  if (kind === "escalation") {
    return "asked because the command requests leaving the sandbox";
  }
  return null;
}
