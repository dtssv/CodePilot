// Paths and settings that always need a person, whatever the mode or grants.

import { checkDangerousCommand, gitMetadataWriteHit, sensitivePathHit } from "@codepilot/sandbox/sandbox.js";
import { bashSensitiveReadHit, isSandboxEscalation } from "../bashRules.js";
import { possibleBashWrites } from "../bashView.js";
import { gitConfigMutationHit, isReadOnlyCommand } from "../commandSafety.js";
import { ask, type PolicyDecisionInput, type PolicyFacts, policyFacts, type StepVerdict } from "./request.js";

const SENSITIVE_SYSTEM_ROOTS = ["/etc", "/boot", "/System", "/usr/bin", "/usr/sbin", "/bin", "/sbin"];

interface SensitiveFloorHit {
  detail: "sensitive-path" | "git-metadata" | "git-config" | "sensitive-read" | "system-root";
  subject?: string | undefined;
  message: string;
}

/** The one floor scan: the decision turns a hit into an ask and the severity
 * scan treats it as hard, so the two cannot disagree. */
export function scanSensitiveFloor(req: PolicyDecisionInput, facts: PolicyFacts = policyFacts(req)): SensitiveFloorHit | null {
  const { tool, input, cwd } = req;
  const { primary, view } = facts;

  if (tool.permission === "write" && tool.name !== "bash") {
    for (const p of facts.writes) {
      if (sensitivePathHit(p, "write", cwd)) {
        return {
          detail: "sensitive-path",
          subject: p,
          message: "write target is a sensitive path",
        };
      }
      if (gitMetadataWriteHit(p, cwd)) {
        return {
          detail: "git-metadata",
          subject: p,
          message: "write target is inside .git metadata",
        };
      }
    }
  }
  if (view && primary) {
    for (const { target, dir } of possibleBashWrites(view)) {
      if (sensitivePathHit(target, "write", dir)) {
        return {
          detail: "sensitive-path",
          subject: target,
          message: "bash write target is a sensitive path",
        };
      }
      if (gitMetadataWriteHit(target, dir)) {
        return {
          detail: "git-metadata",
          subject: target,
          message: "bash write target is inside .git metadata",
        };
      }
    }
    if (gitConfigMutationHit(view.parsed)) {
      return {
        detail: "git-config",
        message: "bash command mutates git configuration",
      };
    }
    if (bashSensitiveReadHit(primary, view.cwd)) {
      return {
        detail: "sensitive-read",
        message: "bash command reads a sensitive path",
      };
    }
    // System-root mention scan. When the OS sandbox jails this command the
    // kernel — not a textual guess — is the enforcement: writes to /usr/bin
    // simply fail inside the jail, so scanning mentions only taxes benign
    // usage (`/usr/bin/time`, a script referencing /bin/echo) with an
    // unanswerable hard floor. System paths stay unscanned for sandboxed
    // commands; the floor survives for everything that actually runs
    // unconfined (no sandbox, or an escalation that explicitly steps out).
    const confined = req.sandboxOsEnforced === true && !isSandboxEscalation(input);
    if (!confined) {
      for (const root of SENSITIVE_SYSTEM_ROOTS) {
        if (new RegExp(`(^|\\s|=|"|')${root}(/|\\s|$)`).test(primary)) {
          const danger = checkDangerousCommand(primary);
          if (!isReadOnlyCommand(primary, req.extraReadOnlyPrograms) || danger.dangerous) {
            return {
              detail: "system-root",
              subject: root,
              message: "command mutates a sensitive system root",
            };
          }
          break;
        }
      }
    }
  }
  return null;
}

export function sensitiveFloorStep(facts: PolicyFacts): StepVerdict | undefined {
  const hit = scanSensitiveFloor(facts.req, facts);
  return hit
    ? ask(hit.message, {
        kind: "sensitive-floor",
        detail: hit.detail,
        subject: hit.subject,
      })
    : undefined;
}
