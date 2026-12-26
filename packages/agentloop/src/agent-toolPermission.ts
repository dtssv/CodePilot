// Permission decision pipeline for a single tool call: preflight, non-
// interactive resolution (dont-ask / auto classifier), interactive request
// with abort racing, sandbox widening on approval, pattern-narrowed Always
// grants (session/project), audit hook emission, and denial result shaping.
// The outcome is binary: proceed to hooks/validation, or short-circuit with
// the already-shaped tool result.

import { randomUUID } from "node:crypto";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event, PermissionDecisionAuditScope, PermissionDecisionAuditSource } from "@codepilot/contracts/events.js";
import {
  alwaysAuditScope,
  alwaysPersistScope,
  describeInvalidResolution,
  isAlwaysGrant,
  normalizePermissionResolution,
  VALID_PERMISSION_RESOLUTIONS,
} from "@codepilot/contracts/permissionResolution.js";
import { buildPermissionDecisionEvent } from "@codepilot/permissions/permissionAudit.js";
import { PermissionEngine } from "@codepilot/permissions/permissionEngine.js";
import { permissionDenialContent } from "@codepilot/permissions/permissions.js";
import type { AgentDeps } from "./agent.js";
import type { ToolExecResult } from "./agent-tools.js";

export type ToolPermissionOutcome =
  | { kind: "proceed"; decidedPolicyVersion: number; modeSwitchAlways: false | "session" | "project" | "user" }
  | { kind: "short"; result: ToolExecResult };

/** Resolve the permission decision for one tool call. */
export async function resolveToolPermission(args: {
  tc: ToolUseBlock;
  deps: AgentDeps;
  tool: NonNullable<ReturnType<AgentDeps["tools"]["get"]>>;
  effectiveInput: unknown;
  emit: (e: Event) => Promise<void>;
  endToolSpan: (err?: Error) => void;
  tracer: ReturnType<typeof import("@codepilot/telemetry/telemetry.js").getTracer>;
  toolSpan: unknown;
  /** Batch-preflighted outcome for this exact invocation. User-approved calls
   * remain approved unless policy now denies the call outright. */
  predecided?: ToolPermissionOutcome;
  reviewEvidence?: () => import("@codepilot/permissions/permissionClassifier.js").ReviewEvidence;
  /** True when the resolution runs against a partial input still streaming
   * (path closed, content pending). The approval card must not render a
   * content preview — a diff computed from partial content would read as
   * complete. The reason text tells the reviewer where the real content is:
   * streaming live in the transcript. */
  streamingPartial?: boolean;
}): Promise<ToolPermissionOutcome> {
  const { tc, deps, tool, effectiveInput, emit, endToolSpan, tracer, reviewEvidence } = args;
  const toolSpan = args.toolSpan as { spanId: string } | undefined;
 // Permission check.
  const check = deps.permissions.preflightDetailed(tool, effectiveInput);
  if (args.predecided && (args.predecided.kind === "short" || check.decision !== "deny")) {
    return args.predecided;
  }
  const auditPolicyVersion = deps.permissions.policyAuditRevision;
  let decision: import("@codepilot/contracts/permissions.js").PermissionDecision = "allow";
 // Set when the host declines WITH a correction message — surfaced to the
 // model as the tool result so a denial becomes steering, not a dead end.
  let denyFeedback: string | undefined;
 // True when `denyFeedback` is a complete system-authored message (dont-ask /
 // auto classifier) rather than a human's correction, so it is surfaced to the
 // model verbatim instead of wrapped in "the user declined …".
  let denyFeedbackIsSystem = false;
 // Set when the user chose "deny & stop": deny this call AND end the prompt.
  let abortTurn = false;
 // Set by a non-interactive mode (dont-ask / auto classifier) that resolves a
 // would-be prompt without the UI, so the interactive block below is skipped.
  let resolvedWithoutPrompt = false;
  /** Audit fields for PostPermissionDecision (observational hook). */
  let permReason: string | undefined;
  let permScope: PermissionDecisionAuditScope = "once";
  /** Decision as recorded for audit before always→allow normalization. */
  let permRecorded: string = "allow";
  let permSource: PermissionDecisionAuditSource = "policy";
  let grantedRules: string[] | undefined;
  let handlerErrorReason: string | undefined;
  let interactiveRequestId: string | undefined;
  /** Reviewer coverage record, captured when the classifier runs regardless
   * of who makes the final decision — coverage measurement needs the uncertain
   * episodes too, or the audit can only see verdicts that decided outcomes. */
  let classifierAudit: Extract<Event, { type: "permission_decision" }>["classifier"];
  /** A PermissionCheck chain allow that still owes the reviewer its say:
   * settles the call only if the reviewer abstains. */
  let hookChainAllow: { reason: string } | undefined;
  if (check.decision === "ask") {
 // The PermissionCheck adjudication chain runs before every other ask
 // processor: configured hooks are the outermost policy layer, so modes,
 // the classifier, and the interactive prompt only ever see what the chain
 // left at ask. Hard-floor asks never enter the chain — sensitive-path,
 // escalation, and boundary floors are not hook-rewritable by design.
    if (
      deps.hooks?.hasHooks("PermissionCheck") &&
      deps.permissions.askSeverity(tool, effectiveInput) === "soft"
    ) {
      const { primaryArgOf } = await import("@codepilot/permissions/permissions.js");
      const chainResult = await deps.hooks
        .runPermissionCheck({
          event: "PermissionCheck",
          tool: tc.name,
          input: effectiveInput,
          ...(primaryArgOf(tc.name, effectiveInput) !== undefined
            ? { primaryArg: primaryArgOf(tc.name, effectiveInput) }
            : {}),
          cwd: deps.cwd,
          internalDecision: "ask",
          internalReason: check.reason,
          provenanceKind: check.provenance.kind,
        })
        .catch(() => undefined);
      if (chainResult && chainResult.decision !== "ask") {
        const reviewerPending =
          chainResult.decision === "allow" &&
          deps.permissions.getMode() === "auto" &&
          !!deps.permissionClassifier &&
          !deps.permissions.classifierShouldDefer();
        if (reviewerPending) {
          // The reviewer is the chain's builtin-tier final element: a hook
          // allow is a verdict it may tighten but never one that bypasses it —
          // otherwise the allow would be a way to loosen the reviewer's deny,
          // breaking tier monotonicity. Remember the hook verdict so an
          // abstaining (uncertain) reviewer can still fall back on it.
          hookChainAllow = {
            reason:
              chainResult.reason ??
              (chainResult.decidedBy ? `PermissionCheck hook ${chainResult.decidedBy}` : "PermissionCheck hook"),
          };
        } else {
          decision = chainResult.decision;
          permSource = "hook";
          permScope = "auto";
          permReason =
            chainResult.reason ??
            (chainResult.decidedBy ? `PermissionCheck hook ${chainResult.decidedBy}` : "PermissionCheck hook");
          resolvedWithoutPrompt = true;
          if (chainResult.decision === "deny") {
            denyFeedback =
              `A configured PermissionCheck hook refused \`${tc.name}\`: ${permReason} ` +
              `Adjust the approach instead of re-issuing the same call.`;
            denyFeedbackIsSystem = true;
          }
        }
      }
    }
    if (!resolvedWithoutPrompt) {
 // Non-interactive permission modes resolve a would-be prompt without the UI.
  // `dont-ask` denies every ask; `auto` routes SOFT asks to a background
  // classifier but HARD-floor asks still prompt.
    const permMode = deps.permissions.getMode();
    if (permMode === "dont-ask") {
      decision = "deny";
      permScope = "auto";
      permSource = "mode";
      permReason = "dont-ask mode";
      if (deps.config.dontAskFeedback !== false) {
        denyFeedback =
          `This session is configured to run without permission prompts (dont-ask mode). ` +
          `\`${tc.name}\` has no matching allow rule, so it was refused. ` +
          (check.provenance.kind === "escalation"
            ? `Retry the same command without \`escalate_sandbox\` to run it inside the OS sandbox.`
            : `Work with what is already permitted, or report that an allow rule is needed.`);
        denyFeedbackIsSystem = true;
      }
      resolvedWithoutPrompt = true;
    } else if (
      permMode === "auto" &&
      deps.permissionClassifier &&
      deps.permissions.askSeverity(tool, effectiveInput) === "soft" &&
      !deps.permissions.classifierShouldDefer()
    ) {
      const classifySpan = tracer.enabled
        ? tracer.startSpan("codepilot.permission_classify", {
            parentSpanId: toolSpan?.spanId ?? deps.parentSpan?.spanId,
            attributes: { "codepilot.tool_name": tc.name },
          })
        : undefined;
      const req = deps.permissions.buildRequest(
        `perm_${randomUUID()}`,
        tool,
        effectiveInput,
      );
      const { buildClassificationInput } = await import("@codepilot/permissions/permissionClassifier.js");
      const { primaryArgOf } = await import("@codepilot/permissions/permissions.js");
      const classifyInput = buildClassificationInput(
        tool,
        primaryArgOf(tc.name, effectiveInput),
        deps.cwd,
        req.reason,
        reviewEvidence?.(),
      );
      const verdict = await deps.permissionClassifier
        .classify(classifyInput, deps.signal)
        .catch(() => ({ decision: "uncertain" as const }));
      classifierAudit = {
        verdict: verdict.decision,
        ...("confidence" in verdict && verdict.confidence !== undefined
          ? { confidence: verdict.confidence }
          : {}),
        ...("demotedFrom" in verdict && verdict.demotedFrom
          ? { demotedFrom: verdict.demotedFrom }
          : {}),
        ...("evidenceCited" in verdict && verdict.evidenceCited
          ? { evidenceCited: verdict.evidenceCited.slice(0, 500) }
          : {}),
        ...(classifyInput.transcriptTokens !== undefined
          ? { evidenceTokens: classifyInput.transcriptTokens }
          : {}),
      };
      if (classifySpan) {
        classifySpan.attributes["codepilot.decision"] = verdict.decision;
        tracer.end(classifySpan);
      }
      if (verdict.decision === "allow") {
        deps.permissions.recordClassifierVerdict(false);
        decision = "allow";
        permScope = "auto";
        permSource = "classifier";
        permReason = verdict.reason ? `classifier allow: ${verdict.reason}` : "classifier allow";
        resolvedWithoutPrompt = true;
      } else if (verdict.decision === "deny") {
        deps.permissions.recordClassifierVerdict(true);
        decision = "deny";
        permScope = "auto";
        permSource = "classifier";
        permReason = verdict.reason;
        denyFeedback =
          `Auto-permission classifier refused \`${tc.name}\`: ${verdict.reason} ` +
          `Adjust the approach instead of re-issuing the same call.`;
        denyFeedbackIsSystem = true;
        resolvedWithoutPrompt = true;
      } else {
        // uncertain → reset the streak (not a denial). When the adjudication
        // chain already produced an explicit allow, that configured verdict
        // settles the call — the reviewer abstaining must not undo the user's
        // own policy; otherwise the uncertain fallthrough prompts the user.
        deps.permissions.recordClassifierVerdict(false);
        if (hookChainAllow) {
          decision = "allow";
          permScope = "auto";
          permSource = "hook";
          permReason = hookChainAllow.reason;
          resolvedWithoutPrompt = true;
        }
      }
    }
    }
  }
  // When the user picks Always on suggest_mode, stamp rememberAuto on the
  // mode_request block and notify the session (auto-accept + optional persist).
  let modeSwitchAlways: false | "session" | "project" | "user" = false;
  if (check.decision === "ask" && !resolvedWithoutPrompt) {
 // Telemetry: one child span per interactive permission request.
    const permSpan = tracer.enabled
      ? tracer.startSpan("codepilot.permission_request", {
          parentSpanId: toolSpan?.spanId ?? deps.parentSpan?.spanId,
          attributes: { "codepilot.tool_name": tc.name },
        })
      : undefined;
    if (!deps.onPermissionRequest) {
      // Headless: deny by default. Mode-switch tools auto-allow (same as the
      // prior ask_user headless path) so plan_done / suggest_mode still work
      // in CI / scripted runs.
      const planDone =
        tc.name === "plan" &&
        (effectiveInput as { action?: unknown } | null)?.action === "done";
      decision =
        tc.name === "suggest_mode" || planDone
          ? "allow"
          : "deny";
      permSource = "headless";
      permScope = "once";
      permReason = decision === "allow"
        ? "headless mode-switch auto-allow"
        : "headless permission request denied";
    } else {
      await emit({ type: "status", status: "waiting_permission" });
      const reqId = `perm_${randomUUID()}`;
      interactiveRequestId = reqId;
      const req = deps.permissions.buildRequest(reqId, tool, effectiveInput, check);
      // bash_kill / write_stdin only pass job_id — attach the real command
      // so the approval UI is not opaque JSON.
      if (args.streamingPartial) {
        req.reason +=
          "\nThe content is still being generated — it streams live in the transcript.";
      } else {
        await deps.permissions.enrichForDisplay(req, deps.cwd).catch(() => undefined);
      }
      if (deps.hooks?.hasHooks("PermissionRequest")) {
        await deps.hooks
          .runPermissionRequest({
            tool: tc.name,
            input: effectiveInput,
            requestId: reqId,
            reason: req.reason,
          })
          .catch(() => undefined);
      }
      permSource = "user";
      try {
        // Stop must unblock this wait; otherwise the prompt never finishes
        // and the follow-up queue cannot drain.
        const resolution = await racePermissionWithAbort(
          deps.onPermissionRequest(req),
          deps.signal,
        );
        const answer = normalizePermissionResolution(resolution);
        decision = answer.decision;
        abortTurn = answer.abortTurn;
        if (answer.feedback !== undefined) denyFeedback = answer.feedback;
        if ("invalid" in answer) {
          permSource = "handler-error";
          handlerErrorReason = `invalid permission resolution: ${describeInvalidResolution(answer.invalid)}`;
          await emit({
            type: "system_notice",
            id: `perm_invalid_${randomUUID()}`,
            kind: "permission_resolution_invalid",
            text:
              `The permission handler returned an invalid resolution for \`${tc.name}\` ` +
              `(${describeInvalidResolution(answer.invalid)}), so the call was denied. ` +
              `Valid resolutions are ${VALID_PERMISSION_RESOLUTIONS}.`,
            ts: Date.now(),
          });
        }
      } catch (err) {
        decision = "deny";
        permSource = "handler-error";
        handlerErrorReason = "permission handler failed";
        void err;
      }
      if (decision === "deny" && deps.signal?.aborted) permSource = "abort";
      if (decision !== "deny" && req.sandboxExpand && deps.expandSandboxWritable) {
 // Allow once / session Always → session-only root; project and global
 // Always also persist writablePaths so the folder grant survives.
        try {
          const persistScope = alwaysPersistScope(decision);
          await deps.expandSandboxWritable(req.sandboxExpand.path, {
            persist: persistScope !== undefined,
            ...(persistScope ? { persistScope } : {}),
          });
        } catch (err) {
          endToolSpan(
            new Error(
              `failed to expand sandbox writable path: ${(err as Error).message}`,
            ),
          );
          return { kind: "short", result: {
            content:
              `failed to expand sandbox writable path ` +
              `${req.sandboxExpand.path}: ${(err as Error).message}`,
            isError: true,
            error: { code: "sandbox_denied", retryable: false, origin: "sandbox" },
          } };
        }
      }
      if (isAlwaysGrant(decision)) {
        permScope = alwaysAuditScope(decision);
        permReason =
          decision === "always-project"
            ? "user always-project grant"
            : decision === "always-user"
              ? "user always-user grant"
              : "user always (session) grant";
        permRecorded = decision;
        if (tc.name === "suggest_mode") {
          modeSwitchAlways =
            decision === "always-project" ? "project" : decision === "always-user" ? "user" : "session";
        }
        // The grant records EXACTLY the rules the approval card displayed
        // (req.alwaysProposal — server-computed, what-you-see-is-what-you-get).
        // Legacy special-flow fallback: escalations their exact unsandboxed
        // pattern, mode switches their tool, and older network requests their
        // primary host rule. When neither exists the button
        // could not have been offered by an up-to-date client — a stale one
        // gets an honest downgrade to allow-once rather than a dead rule.
        const specialRule = req.networkDomain?.rule;
        const escalated = !!req.sandboxEscalation;
        const modeSwitch =
          tc.name === "suggest_mode" ||
          (tc.name === "plan" && (effectiveInput as { action?: unknown } | null)?.action === "done");
        const rules: string[] = req.alwaysProposal?.rules.length
          ? [...req.alwaysProposal.rules]
          : specialRule || escalated || modeSwitch
            ? [specialRule ?? PermissionEngine.suggestRule(tool, effectiveInput)]
            : [];
        if (rules.length === 0) {
          permReason = "user allow (no grantable rule — always unavailable)";
        } else {
          grantedRules = [...rules];
        }
        if (escalated) {
          // Jail-drop Always: escalation-scoped session grant only (same
          // pattern as sandboxed Always). Do not persist to project config.
          for (const rule of rules) deps.permissions.addSessionEscalationRule(rule);
        } else {
          for (const rule of rules) {
            deps.permissions.addSessionRule(rule, "allow");
          }
          // Project and global Always persist the SAME narrowed rules so they
          // auto-apply in future sessions. Best-effort: a write failure must
          // not fail the tool call — the session grant above already covers
          // the rest of this session.
          const persistScope = alwaysPersistScope(decision);
          if (persistScope) {
            try {
              const { persistRule } = await import("@codepilot/permissions/permissions.js");
              for (const rule of rules) {
                await persistRule(deps.cwd, rule, "allow", persistScope);
              }
            } catch {
              /* persistence is opt-in sugar; never block the tool on it */
            }
          }
        }
        decision = "allow";
      } else if (decision === "allow") {
        permScope = "once";
        permReason = "user allow";
      } else if (decision === "deny") {
        permScope = "once";
        permReason = handlerErrorReason
          ?? (permSource === "abort"
            ? "permission request aborted"
            : abortTurn
              ? "user deny & stop"
              : denyFeedback
                ? "user deny with feedback"
                : "user deny");
      }
      if (modeSwitchAlways) {
        try {
          deps.onModeSuggestionAlways?.(
            modeSwitchAlways === "project" ? "repo" : modeSwitchAlways === "user" ? "user" : "session",
          );
        } catch {
          /* best-effort */
        }
      }
      await emit({ type: "status", status: "running" });
    }
    if (permSpan) {
      permSpan.attributes["codepilot.decision"] = decision;
      tracer.end(permSpan);
    }
  } else if (check.decision !== "ask") {
    // preflight returned a concrete allow/deny — carry it through. (A resolved
    // ask keeps the decision set by the non-interactive path above.)
    decision = check.decision;
    const ruleBacked = check.provenance.kind === "allow-rule" ||
      check.provenance.kind === "deny-rule" ||
      check.provenance.kind === "fallback-allow";
    permScope = ruleBacked ? "rule" : "policy";
    permSource = ruleBacked ? "rule" : "policy";
    permReason = check.reason;
  }

  if (permRecorded !== "always" && permRecorded !== "always-project" && permRecorded !== "always-user") {
    permRecorded = decision;
  }
  // Policy version the (final) permission decision was made under; a result
  // cached below is only replayed while the policy is still this version.
  const decidedPolicyVersion = deps.permissions.policyVersion;
  await emit(buildPermissionDecisionEvent({
    invocationId: tc.id,
    ...(interactiveRequestId ? { requestId: interactiveRequestId } : {}),
    toolCallId: tc.id,
    tool: tc.name,
    decision: decision === "deny" ? "deny" : "allow",
    source: permSource,
    scope: permScope,
    ...(permReason ? { reason: permReason } : {}),
    cause: check.provenance,
    matrixStep: check.matrixStep,
    policyVersion: auditPolicyVersion,
    toolInput: effectiveInput,
    ...(grantedRules ? { grantedRules } : {}),
    ...(classifierAudit ? { classifier: classifierAudit } : {}),
  }));

  if (deps.hooks?.hasHooks("PostPermissionDecision")) {
    await deps.hooks
      .runPostPermissionDecision({
        tool: tc.name,
        decision: permRecorded,
        reason: permReason,
        scope: permScope,
        cause: check.provenance,
        input: effectiveInput,
      })
      .catch(() => undefined);
  }
  if (decision === "deny" && deps.hooks?.hasHooks("PermissionDenied")) {
    await deps.hooks
      .runPermissionDenied({
        tool: tc.name,
        input: effectiveInput,
        reason: permReason,
        scope: permScope,
        cause: check.provenance,
      })
      .catch(() => undefined);
  }

  if (decision === "deny") {
    endToolSpan(new Error(`permission denied for tool ${tc.name}`));
    // "Deny & stop": record the denial AND signal the loop to end the prompt.
    if (abortTurn) {
      return { kind: "short", result: {
        content: `The user denied \`${tc.name}\` and stopped the turn.`,
        isError: true,
        aborted: true,
        error: { code: "permission_denied", retryable: false, origin: "user" },
      } };
    }
    // Decline-with-feedback: hand the correction to the model so it can adapt
    // (e.g. edit a different file) instead of just seeing "denied". A
    // system-authored message (dont-ask / auto classifier) is already a complete
    // instruction and is surfaced verbatim; a human's correction is wrapped.
    if (denyFeedback && denyFeedback.trim().length > 0) {
      return { kind: "short", result: {
        content: denyFeedbackIsSystem
          ? denyFeedback.trim()
          : `The user declined \`${tc.name}\` and left this instruction: ${denyFeedback.trim()}\n` +
            `Follow it instead of re-issuing the same call.`,
        isError: true,
        error: { code: "permission_denied", retryable: false, origin: "user" },
      } };
    }
    // A denied sandbox escalation is not a denied command: the model can
    // almost always still run it inside the jail, so say so explicitly —
    // headless runs otherwise dead-end on a refusal that was only ever
    // about stepping out of the sandbox.
    const escalationRecovery =
      check.provenance.kind === "escalation"
        ? " You may retry the same command without `escalate_sandbox` to run it inside the OS sandbox."
        : "";
    return { kind: "short", result: {
      content: permissionDenialContent(tc.name, permScope, permReason) + escalationRecovery,
      isError: true,
      error: { code: "permission_denied", retryable: false, origin: "permission" },
    } };
  }

  return { kind: "proceed", decidedPolicyVersion, modeSwitchAlways };
}

/** Resolve with the permission decision, or `"deny"` as soon as `signal` aborts. */
function racePermissionWithAbort(
  pending: Promise<import("@codepilot/contracts/permissions.js").PermissionResolution>,
  signal: AbortSignal | undefined,
): Promise<import("@codepilot/contracts/permissions.js").PermissionResolution> {
  if (!signal) return pending;
  if (signal.aborted) return Promise.resolve("deny");
  return new Promise((resolve) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      resolve("deny");
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void pending.then(
      (d) => {
        signal.removeEventListener("abort", onAbort);
        resolve(d);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve("deny");
      },
    );
  });
}
