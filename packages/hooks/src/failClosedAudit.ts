// Audit of decision-gate hooks without an explicit `failClosed` flag: they
// FAIL CLOSED unless failPolicy covers the event. Operators relying on lenient
// behavior see which hooks changed and how to declare leniency explicitly
// (failClosed: false / failPolicy "open"). Pure analysis: no execution, no I/O.
// @module hooks/failClosedAudit

import type { HooksConfig } from "@codepilot/contracts/hooks.js";

/** Events whose hooks reach the failClosedFor resolution — decision gates
 * where failure behavior is security-relevant. Notification-grade events
 * (warnings only) never need the declaration. */
const DECISION_GATE_EVENTS = ["PreToolUse", "UserPromptSubmit", "PreCompact"] as const;
type DecisionGateEvent = (typeof DECISION_GATE_EVENTS)[number];

interface UndeclaredHook {
  event: string;
  matcher?: string;
  command?: string;
}

/** Decision-gate hook entries whose failure behavior rides the flipped
 * fail-closed default undeclared: no entry-level `failClosed`, no event-level
 * `failPolicy` coverage. Observer-mode entries are excluded — they cannot
 * affect outcomes regardless. */
export function undeclaredFailClosedHooks(config: HooksConfig | undefined): UndeclaredHook[] {
  if (!config) return [];
  const out: UndeclaredHook[] = [];
  for (const event of DECISION_GATE_EVENTS) {
    if (config.failPolicy?.[event] !== undefined) continue; // event-level coverage exists
    const entries = config[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as { failClosed?: boolean; mode?: string; matcher?: string; command?: string };
      if (e.mode === "observer") continue;
      if (e.failClosed !== undefined) continue;
      out.push({
        event,
        ...(e.matcher !== undefined ? { matcher: e.matcher } : {}),
        ...(e.command !== undefined ? { command: e.command } : {}),
      });
    }
  }
  return out;
}
