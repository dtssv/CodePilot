// Failure-driven sandbox escalation: when a command fails BECAUSE of the OS
// jail (not on its own), adjudicate a jail-widened retry through the same
// approval matrix — escalation session rules, yolo auto,
// small-model classifier, or a human prompt — instead of leaving the model
// to rediscover `escalate_sandbox` on its own. Security properties:
//  - hard floors (dangerous / indirect / sensitive-read commands) never reach
//    the classifier: human-only interactive, hard deny non-interactive;
//  - network denials retry with ONLY the network dimension widened — file
//    system write/read fences stay enforced (smaller blast radius than a
//    full jail drop);
//  - classifier errors/uncertainty fail closed;
//  - every outcome is audit-emitted with its source.

import { parseCommand } from "./commandSafety.js";
import { checkDangerousCommand } from "@codepilot/sandbox/sandbox.js";
import {
  bashSensitiveReadHit,
  hasIndirectExecution,
  suggestBashRule,
} from "./bashRules.js";
import type { PermissionClassifier } from "./permissionClassifier.js";
import { buildClassificationInput } from "./permissionClassifier.js";
import type { PermissionEngine } from "./permissionEngine.js";

export type SandboxDenialKind = "network" | "write" | "other";

export interface EscalationVerdict {
  approved: boolean;
  source: "rule" | "policy" | "classifier" | "user" | "none";
  reason?: string;
}

export interface EscalationEvalDeps {
  permissions: PermissionEngine;
  escalationClassifier?: PermissionClassifier;
  /** Interactive permission prompt channel — absent in headless/detached
   * contexts, where an uncertain classifier must deny (fail closed). */
  requestHuman?: (command: string, justification: string) => Promise<"allow" | "always" | "deny">;
  /** Review evidence for the classifier: user goal + recent tool activity. */
  evidence?: { goal?: string; recentActivity?: string };
  signal?: AbortSignal;
}

const OUTPUT_EVIDENCE_CAP = 1_500;

/** Try-first gate for model-initiated escalation. `escalate_sandbox` is a
 * last resort, not a shortcut: it is honored only when the same command was
 * already attempted inside the OS jail this session (evidence) or a prior
 * escalation-scoped Always grant covers it. Otherwise the escalation fields
 * are stripped before preflight so the command runs sandboxed first — a
 * genuine jail failure then re-enters through the failure-driven retry loop,
 * which adjudicates the widening itself. This kills the preemptive-escalation
 * essay without weakening any floor: stripping only ever makes a command
 * MORE confined, never less. */
export function stripPreemptiveEscalation(
  input: unknown,
  probes: { covered: boolean; evidenced: boolean },
): { input: unknown; stripped: boolean } {
  if (!input || typeof input !== "object") return { input, stripped: false };
  const rec = input as Record<string, unknown>;
  if (rec.escalate_sandbox !== true) return { input, stripped: false };
  if (probes.covered || probes.evidenced) return { input, stripped: false };
  const next = { ...rec };
  delete next.escalate_sandbox;
  delete next.justification;
  return { input: next, stripped: true };
}

/** True when a retry-with-widened-jail is even worth adjudicating: the command
 * is not independently dangerous in a way no escalation should ever auto-run.
 * Mirrors the hard-floor half of the preflight escalation gate. */
function escalationHardFloorHit(command: string, cwd: string): string | undefined {
  if (checkDangerousCommand(command).dangerous) return "dangerous command";
  if (hasIndirectExecution(parseCommand(command))) return "indirect execution";
  const sensitive = bashSensitiveReadHit(command, cwd);
  if (sensitive) return `sensitive path ${sensitive}`;
  return undefined;
}

/** Adjudicate one jail-widened retry. The matrix (first match wins):
 *  1. prior escalation Always grant (session rule) → approve;
 *  2. yolo mode → approve (the user already accepted everything);
 *  3. hard-floor commands (dangerous/indirect/sensitive) → human or deny;
 *  4. auto/non-interactive → escalation classifier, uncertain falls to human
 *     when one is reachable, else denies;
 *  5. interactive ask → human prompt;
 *  6. dont-ask/headless without classifier → deny. */
export async function evaluateSandboxEscalation(args: {
  command: string;
  denialKind: SandboxDenialKind;
  outputEvidence: string;
  cwd: string;
  deps: EscalationEvalDeps;
}): Promise<EscalationVerdict> {
  const { command, denialKind, outputEvidence, cwd, deps } = args;
  const mode = deps.permissions.getMode();

  // 1. A prior escalation-scoped Always covers this exact command pattern.
  if (deps.permissions.escalationCovers(command)) {
    return { approved: true, source: "rule", reason: "prior escalation grant" };
  }

  const floorHit = escalationHardFloorHit(command, cwd);

  // 2. yolo auto-approves ordinary escalations — but hard-floor commands
  // still demand a human even here (same invariant as preflight).
  if (mode === "yolo" && !floorHit) {
    return { approved: true, source: "policy", reason: "yolo mode" };
  }

  const justification =
    `OS sandbox blocked this command (${denialKind} denial); ` +
    `retrying with ${denialKind === "network" ? "network access widened" : "the jail dropped"} for this one command.`;

  // 3. Hard-floor commands: only a human may vouch, ever.
  if (floorHit) {
    if (!deps.requestHuman) {
      return { approved: false, source: "none", reason: `${floorHit} — human approval required, none available` };
    }
    return await promptHuman(deps, command, justification);
  }

  // 4. Classifier adjudication for auto mode and non-interactive contexts
  // (detached children force auto semantics). dont-ask never adjudicates.
  const useClassifier =
    mode === "auto" || (!deps.requestHuman && mode !== "dont-ask");
  if (useClassifier && deps.escalationClassifier) {
    const input = buildClassificationInput(
      { name: "bash", permission: "execute" },
      command,
      cwd,
      `SANDBOX ESCALATION (${denialKind} denial). Denial evidence from the jailed run:\n` +
        outputEvidence.slice(-OUTPUT_EVIDENCE_CAP),
      deps.evidence,
    );
    const verdict = await deps.escalationClassifier.classify(input, deps.signal);
    if (verdict.decision === "allow") {
      return { approved: true, source: "classifier" };
    }
    if (verdict.decision === "deny") {
      return { approved: false, source: "classifier", reason: verdict.reason };
    }
    // uncertain → fall through to a human when reachable; deny otherwise.
    if (!deps.requestHuman) {
      return { approved: false, source: "classifier", reason: "classifier uncertain — no human reachable" };
    }
  } else if (!deps.requestHuman) {
    // No classifier, no human: nothing can vouch.
    return { approved: false, source: "none", reason: `mode ${mode} cannot adjudicate escalation non-interactively` };
  }

  // 5. Human prompt (ask mode, auto+uncertain, or hard floor above).
  if (mode === "dont-ask") {
    return { approved: false, source: "none", reason: "dont-ask mode" };
  }
  return await promptHuman(deps, command, justification);
}

async function promptHuman(
  deps: EscalationEvalDeps,
  command: string,
  justification: string,
): Promise<EscalationVerdict> {
  const answer = await deps.requestHuman!(command, justification);
  if (answer === "deny") {
    return { approved: false, source: "user", reason: "user denied escalation" };
  }
  if (answer === "always") {
    // Same narrowing as the pre-execution path: exact command-line grant,
    // session-scoped, never persisted.
    deps.permissions.addSessionEscalationRule(suggestBashRule(command));
    return { approved: true, source: "user", reason: "user always (escalation)" };
  }
  return { approved: true, source: "user", reason: "user allow" };
}
