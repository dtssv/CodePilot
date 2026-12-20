// Shared bash hard-floor scan used by both pre-execution permission
// adjudication and failure-driven sandbox escalation. The scan is intentionally
// narrower than the full policy evaluator: it identifies command envelopes no
// classifier or mode default may auto-approve.

import { checkDangerousCommand } from "@codepilot/sandbox/sandbox.js";
import { bashSensitiveReadHit, hasIndirectExecution } from "./bashRules.js";
import { parseCommand } from "./commandSafety.js";

/** Reason a bash command must remain human-gated during escalation, or
 * undefined when ordinary policy/classifier adjudication may consider it. */
export function bashEscalationHardFloorHit(command: string, cwd: string): string | undefined {
  if (checkDangerousCommand(command).dangerous) return "dangerous command";
  if (hasIndirectExecution(parseCommand(command))) return "indirect execution";
  const sensitive = bashSensitiveReadHit(command, cwd);
  if (sensitive) return `sensitive path ${sensitive}`;
  return undefined;
}
