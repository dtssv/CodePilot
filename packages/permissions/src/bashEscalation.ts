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

import { suggestBashRule } from "./bashRules.js";
import { bashEscalationHardFloorHit } from "./bashHardFloor.js";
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

type EscalationMatrixFacts = {
  mode: string;
  floorHit?: string;
  humanReachable: boolean;
  classifierAvailable: boolean;
  useClassifier: boolean;
  coveredByRule: boolean;
};

type EscalationMatrixArgs = {
  command: string;
  floorHit?: string;
  denialKind: SandboxDenialKind;
  outputEvidence: string;
  cwd: string;
  deps: EscalationEvalDeps;
  justification: string;
};

type EscalationMatrixRow = {
  id: string;
  when(facts: EscalationMatrixFacts): boolean;
  adjudicate(args: EscalationMatrixArgs): Promise<EscalationVerdict | undefined>;
};

/** Failure-driven adjudication rows, first match wins. This is deliberately
 * not the pre-execution policy matrix: preflight decides whether the original
 * invocation may start at all, while these rows decide only whether a retry
 * widened beyond the OS jail may run after that invocation failed because of
 * the jail. The ordering is explicit so rule grants, mode auto-approval,
 * classifier adjudication, human fallback, and fail-closed denial cannot be
 * accidentally reordered. */
const SANDBOX_ESCALATION_ADJUDICATION_MATRIX: readonly EscalationMatrixRow[] = [
  {
    id: "session-escalation-rule",
    when: (f) => f.coveredByRule,
    adjudicate: async () => ({ approved: true, source: "rule", reason: "prior escalation grant" }),
  },
  {
    id: "yolo-ordinary-escalation",
    when: (f) => f.mode === "yolo" && !f.floorHit,
    adjudicate: async () => ({ approved: true, source: "policy", reason: "yolo mode" }),
  },
  {
    id: "hard-floor-dont-ask",
    when: (f) => Boolean(f.floorHit) && f.mode === "dont-ask",
    adjudicate: async () => ({ approved: false, source: "none", reason: "dont-ask mode cannot vouch for a hard-floor escalation" }),
  },
  {
    id: "hard-floor-no-human",
    when: (f) => Boolean(f.floorHit) && !f.humanReachable,
    adjudicate: async (args) => ({
      approved: false,
      source: "none",
      reason: `${args.floorHit} — human approval required, none available`,
    }),
  },
  {
    id: "hard-floor-human",
    when: (f) => Boolean(f.floorHit),
    adjudicate: async (args) => promptHuman(args.deps, args.command, args.justification),
  },
  {
    id: "escalation-classifier",
    when: (f) => f.useClassifier && f.classifierAvailable,
    adjudicate: async (args) => {
      const input = buildClassificationInput(
        { name: "bash", permission: "execute" },
        args.command,
        args.cwd,
        `SANDBOX ESCALATION (${args.denialKind} denial). Denial evidence from the jailed run:\n` +
          args.outputEvidence.slice(-OUTPUT_EVIDENCE_CAP),
        args.deps.evidence,
      );
      const verdict = await Promise.resolve()
        .then(() => args.deps.escalationClassifier!.classify(input, args.deps.signal))
        .catch(() => ({ decision: "uncertain" as const }));
      if (verdict.decision === "allow") return { approved: true, source: "classifier" };
      if (verdict.decision === "deny") return { approved: false, source: "classifier", reason: verdict.reason };
      if (!args.deps.requestHuman) {
        return { approved: false, source: "classifier", reason: "classifier uncertain — no human reachable" };
      }
      return undefined;
    },
  },
  {
    id: "no-noninteractive-adjudicator",
    when: (f) => !f.humanReachable,
    adjudicate: async (args) => ({
      approved: false,
      source: "none",
      reason: `mode ${args.deps.permissions.getMode()} cannot adjudicate escalation non-interactively`,
    }),
  },
  {
    id: "dont-ask-no-prompt",
    when: (f) => f.mode === "dont-ask",
    adjudicate: async () => ({ approved: false, source: "none", reason: "dont-ask mode" }),
  },
  {
    id: "human-fallback",
    when: () => true,
    adjudicate: async (args) => promptHuman(args.deps, args.command, args.justification),
  },
];

/** Adjudicate one jail-widened retry through
 * {@link SANDBOX_ESCALATION_ADJUDICATION_MATRIX}. The rows above are the
 * post-failure counterpart of preflight: they never decide whether the first
 * sandboxed invocation may run, only whether its jail-widened retry may run. */
export async function evaluateSandboxEscalation(args: {
  command: string;
  denialKind: SandboxDenialKind;
  outputEvidence: string;
  cwd: string;
  deps: EscalationEvalDeps;
}): Promise<EscalationVerdict> {
  const { command, denialKind, outputEvidence, cwd, deps } = args;
  const mode = deps.permissions.getMode();
  const floorHit = bashEscalationHardFloorHit(command, cwd);
  const justification =
    `OS sandbox blocked this command (${denialKind} denial); ` +
    `retrying with ${denialKind === "network" ? "network access widened" : "the jail dropped"} for this one command.`;
  const facts: EscalationMatrixFacts = {
    mode,
    ...(floorHit ? { floorHit } : {}),
    humanReachable: Boolean(deps.requestHuman),
    classifierAvailable: Boolean(deps.escalationClassifier),
    useClassifier: mode === "auto" || (!deps.requestHuman && mode !== "dont-ask"),
    coveredByRule: deps.permissions.escalationCovers(command),
  };
  const matrixArgs: EscalationMatrixArgs = {
    command,
    denialKind,
    outputEvidence,
    cwd,
    deps,
    justification,
    ...(floorHit ? { floorHit } : {}),
  };
  for (const row of SANDBOX_ESCALATION_ADJUDICATION_MATRIX) {
    if (!row.when(facts)) continue;
    const verdict = await row.adjudicate(matrixArgs);
    if (verdict) return verdict;
  }
  return { approved: false, source: "none", reason: "no escalation adjudication row matched" };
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
