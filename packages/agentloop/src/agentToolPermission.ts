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
import type { ToolExecResult } from "./agentTools.js";

export type ToolPermissionOutcome =
  | {
      kind: "proceed";
      decidedPolicyVersion: number;
      modeSwitchAlways: false | "session" | "project" | "user";
    }
  | { kind: "short"; result: ToolExecResult };

type PermissionDecision = import("@codepilot/contracts/permissions.js").PermissionDecision;
type PermissionPreflight = ReturnType<AgentDeps["permissions"]["preflightDetailed"]>;
type PermissionRequest = ReturnType<AgentDeps["permissions"]["buildRequest"]>;
type ReviewEvidenceProvider = () => import("@codepilot/permissions/permissionClassifier.js").ReviewEvidence;
type PermissionTracer = ReturnType<typeof import("@codepilot/telemetry/telemetry.js").getTracer>;

interface PermissionResolutionContext {
  tc: ToolUseBlock;
  deps: AgentDeps;
  tool: NonNullable<ReturnType<AgentDeps["tools"]["get"]>>;
  effectiveInput: unknown;
  emit: (e: Event) => Promise<void>;
  endToolSpan: (err?: Error) => void;
  tracer: PermissionTracer;
  toolSpan: { spanId: string } | undefined;
  reviewEvidence: ReviewEvidenceProvider | undefined;
  streamingPartial: boolean;
}

interface PermissionResolutionState {
  decision: PermissionDecision;
  denyFeedback: string | undefined;
  denyFeedbackIsSystem: boolean;
  abortTurn: boolean;
  resolvedWithoutPrompt: boolean;
  permReason: string | undefined;
  permScope: PermissionDecisionAuditScope;
  permRecorded: string;
  permSource: PermissionDecisionAuditSource;
  grantedRules: string[] | undefined;
  handlerErrorReason: string | undefined;
  interactiveRequestId: string | undefined;
  classifierAudit: Extract<Event, { type: "permission_decision" }>["classifier"];
  hookChainAllow: { reason: string } | undefined;
  modeSwitchAlways: false | "session" | "project" | "user";
}

function createPermissionResolutionState(): PermissionResolutionState {
  return {
    decision: "allow",
    denyFeedback: undefined,
    denyFeedbackIsSystem: false,
    abortTurn: false,
    resolvedWithoutPrompt: false,
    permReason: undefined,
    permScope: "once",
    permRecorded: "allow",
    permSource: "policy",
    grantedRules: undefined,
    handlerErrorReason: undefined,
    interactiveRequestId: undefined,
    classifierAudit: undefined,
    hookChainAllow: undefined,
    modeSwitchAlways: false,
  };
}

/** Run the PermissionCheck adjudication chain for a soft ask. */
async function applyPermissionCheckChain(args: {
  ctx: PermissionResolutionContext;
  check: PermissionPreflight;
  state: PermissionResolutionState;
}): Promise<void> {
  const { ctx, check, state } = args;
  const { tc, deps, tool, effectiveInput } = ctx;
  // The PermissionCheck adjudication chain runs before every other ask
  // processor: configured hooks are the outermost policy layer, so modes,
  // the classifier, and the interactive prompt only ever see what the chain
  // left at ask. Hard-floor asks never enter the chain — sensitive-path,
  // escalation, and boundary floors are not hook-rewritable by design.
  if (deps.hooks?.hasHooks("PermissionCheck") && deps.permissions.askSeverity(tool, effectiveInput) === "soft") {
    const { primaryArgOf } = await import("@codepilot/permissions/permissions.js");
    const chainResult = await deps.hooks
      .runPermissionCheck({
        event: "PermissionCheck",
        tool: tc.name,
        input: effectiveInput,
        ...(primaryArgOf(tc.name, effectiveInput) !== undefined ? { primaryArg: primaryArgOf(tc.name, effectiveInput) } : {}),
        cwd: deps.cwd,
        internalDecision: "ask",
        internalReason: check.reason,
        provenanceKind: check.provenance.kind,
      })
      .catch(() => undefined);
    if (chainResult && chainResult.decision !== "ask") {
      const reviewerPending =
        chainResult.decision === "allow" && deps.permissions.getMode() === "auto" && !!deps.permissionClassifier && !deps.permissions.classifierShouldDefer();
      if (reviewerPending) {
        // The reviewer is the chain's builtin-tier final element: a hook
        // allow is a verdict it may tighten but never one that bypasses it —
        // otherwise the allow would be a way to loosen the reviewer's deny,
        // breaking tier monotonicity. Remember the hook verdict so an
        // abstaining (uncertain) reviewer can still fall back on it.
        state.hookChainAllow = {
          reason: chainResult.reason ?? (chainResult.decidedBy ? `PermissionCheck hook ${chainResult.decidedBy}` : "PermissionCheck hook"),
        };
      } else {
        state.decision = chainResult.decision;
        state.permSource = "hook";
        state.permScope = "auto";
        state.permReason = chainResult.reason ?? (chainResult.decidedBy ? `PermissionCheck hook ${chainResult.decidedBy}` : "PermissionCheck hook");
        state.resolvedWithoutPrompt = true;
        if (chainResult.decision === "deny") {
          state.denyFeedback = `A configured PermissionCheck hook refused \`${tc.name}\`: ${state.permReason} Adjust the approach instead of re-issuing the same call.`;
          state.denyFeedbackIsSystem = true;
        }
      }
    }
  }
}

/** Resolve a would-be prompt without the UI (dont-ask mode or auto
 * classifier) when no earlier layer already settled the ask. */
async function resolveNonInteractiveAsk(args: {
  ctx: PermissionResolutionContext;
  check: PermissionPreflight;
  state: PermissionResolutionState;
}): Promise<void> {
  const { ctx, check, state } = args;
  const { tc, deps, tool, effectiveInput, tracer, toolSpan, reviewEvidence } = ctx;
  if (state.resolvedWithoutPrompt) return;
  // Non-interactive permission modes resolve a would-be prompt without the UI.
  // `dont-ask` denies every ask; `auto` routes SOFT asks to a background
  // classifier but HARD-floor asks still prompt.
  const permMode = deps.permissions.getMode();
  if (permMode === "dont-ask") {
    state.decision = "deny";
    state.permScope = "auto";
    state.permSource = "mode";
    state.permReason = "dont-ask mode";
    if (deps.config.dontAskFeedback !== false) {
      state.denyFeedback =
        `This session is configured to run without permission prompts (dont-ask mode). ` +
        `\`${tc.name}\` has no matching allow rule, so it was refused. ` +
        (check.provenance.kind === "escalation"
          ? `Retry the same command without \`escalate_sandbox\` to run it inside the OS sandbox.`
          : `Work with what is already permitted, or report that an allow rule is needed.`);
      state.denyFeedbackIsSystem = true;
    }
    state.resolvedWithoutPrompt = true;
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
    const req = deps.permissions.buildRequest(`perm_${randomUUID()}`, tool, effectiveInput);
    const { buildClassificationInput } = await import("@codepilot/permissions/permissionClassifier.js");
    const { primaryArgOf } = await import("@codepilot/permissions/permissions.js");
    const classifyInput = buildClassificationInput(tool, primaryArgOf(tc.name, effectiveInput), deps.cwd, req.reason, reviewEvidence?.());
    const verdict = await deps.permissionClassifier.classify(classifyInput, deps.signal).catch(() => ({ decision: "uncertain" as const }));
    state.classifierAudit = {
      verdict: verdict.decision,
      ...("confidence" in verdict && verdict.confidence !== undefined ? { confidence: verdict.confidence } : {}),
      ...("demotedFrom" in verdict && verdict.demotedFrom ? { demotedFrom: verdict.demotedFrom } : {}),
      ...("evidenceCited" in verdict && verdict.evidenceCited ? { evidenceCited: verdict.evidenceCited.slice(0, 500) } : {}),
      ...(classifyInput.transcriptTokens !== undefined ? { evidenceTokens: classifyInput.transcriptTokens } : {}),
    };
    if (classifySpan) {
      classifySpan.attributes["codepilot.decision"] = verdict.decision;
      tracer.end(classifySpan);
    }
    if (verdict.decision === "allow") {
      deps.permissions.recordClassifierVerdict(false);
      state.decision = "allow";
      state.permScope = "auto";
      state.permSource = "classifier";
      state.permReason = verdict.reason ? `classifier allow: ${verdict.reason}` : "classifier allow";
      state.resolvedWithoutPrompt = true;
    } else if (verdict.decision === "deny") {
      deps.permissions.recordClassifierVerdict(true);
      state.decision = "deny";
      state.permScope = "auto";
      state.permSource = "classifier";
      state.permReason = verdict.reason;
      state.denyFeedback = `Auto-permission classifier refused \`${tc.name}\`: ${verdict.reason} Adjust the approach instead of re-issuing the same call.`;
      state.denyFeedbackIsSystem = true;
      state.resolvedWithoutPrompt = true;
    } else {
      // uncertain → reset the streak (not a denial). When the adjudication
      // chain already produced an explicit allow, that configured verdict
      // settles the call — the reviewer abstaining must not undo the user's
      // own policy; otherwise the uncertain fallthrough prompts the user.
      deps.permissions.recordClassifierVerdict(false);
      if (state.hookChainAllow) {
        state.decision = "allow";
        state.permScope = "auto";
        state.permSource = "hook";
        state.permReason = state.hookChainAllow.reason;
        state.resolvedWithoutPrompt = true;
      }
    }
  }
}

/** Raise the interactive permission request and apply the user's resolution. */
async function requestInteractivePermission(args: {
  ctx: PermissionResolutionContext;
  check: PermissionPreflight;
  state: PermissionResolutionState;
  onPermissionRequest: NonNullable<AgentDeps["onPermissionRequest"]>;
}): Promise<PermissionRequest> {
  const { ctx, check, state, onPermissionRequest } = args;
  const { tc, deps, tool, effectiveInput, emit } = ctx;
  await emit({ type: "status", status: "waiting_permission" });
  const reqId = `perm_${randomUUID()}`;
  state.interactiveRequestId = reqId;
  const req = deps.permissions.buildRequest(reqId, tool, effectiveInput, check);
  // bash_kill / write_stdin only pass job_id — attach the real command
  // so the approval UI is not opaque JSON.
  if (ctx.streamingPartial) {
    req.reason += "\nThe content is still being generated — it streams live in the transcript.";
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
  state.permSource = "user";
  try {
    // Stop must unblock this wait; otherwise the prompt never finishes
    // and the follow-up queue cannot drain.
    const resolution = await racePermissionWithAbort(onPermissionRequest(req), deps.signal);
    const answer = normalizePermissionResolution(resolution);
    state.decision = answer.decision;
    state.abortTurn = answer.abortTurn;
    if (answer.feedback !== undefined) state.denyFeedback = answer.feedback;
    if ("invalid" in answer) {
      state.permSource = "handler-error";
      state.handlerErrorReason = `invalid permission resolution: ${describeInvalidResolution(answer.invalid)}`;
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
    state.decision = "deny";
    state.permSource = "handler-error";
    state.handlerErrorReason = "permission handler failed";
    void err;
  }
  if (state.decision === "deny" && deps.signal?.aborted) state.permSource = "abort";
  return req;
}

/** Apply an interactive resolution: sandbox widening, Always grants, status
 * bookkeeping. Returns a short result when sandbox widening fails. */
async function applyInteractivePermissionGrant(args: {
  ctx: PermissionResolutionContext;
  state: PermissionResolutionState;
  req: PermissionRequest;
}): Promise<ToolExecResult | null> {
  const { ctx, state, req } = args;
  const { tc, deps, tool, effectiveInput, emit, endToolSpan } = ctx;
  if (state.decision !== "deny" && req.sandboxExpand && deps.expandSandboxWritable) {
    // Allow once / session Always → session-only root; project and global
    // Always also persist writablePaths so the folder grant survives.
    try {
      const persistScope = alwaysPersistScope(state.decision);
      await deps.expandSandboxWritable(req.sandboxExpand.path, {
        persist: persistScope !== undefined,
        ...(persistScope ? { persistScope } : {}),
      });
    } catch (err) {
      endToolSpan(new Error(`failed to expand sandbox writable path: ${(err as Error).message}`));
      return {
        content: `failed to expand sandbox writable path ${req.sandboxExpand.path}: ${(err as Error).message}`,
        isError: true,
        error: { code: "sandbox_denied", retryable: false, origin: "sandbox" },
      };
    }
  }
  if (isAlwaysGrant(state.decision)) {
    state.permScope = alwaysAuditScope(state.decision);
    state.permReason =
      state.decision === "always-project"
        ? "user always-project grant"
        : state.decision === "always-user"
          ? "user always-user grant"
          : "user always (session) grant";
    state.permRecorded = state.decision;
    if (tc.name === "suggest_mode") {
      state.modeSwitchAlways = state.decision === "always-project" ? "project" : state.decision === "always-user" ? "user" : "session";
    }
    // The grant records EXACTLY the rules the approval card displayed
    // (req.alwaysProposal — server-computed, what-you-see-is-what-you-get).
    // Without an `alwaysProposal`, the grant records the rule implied by the
    // request: the exact unsandboxed pattern for an escalation, the tool for a
    // mode switch, and the primary host rule for a network request. When none
    // of those exists the approval button could not have been offered by a
    // current client, so the decision downgrades to allow-once rather than
    // recording a dead rule.
    const specialRule = req.networkDomain?.rule;
    const escalated = !!req.sandboxEscalation;
    const modeSwitch = tc.name === "suggest_mode" || (tc.name === "plan" && (effectiveInput as { action?: unknown | undefined } | null)?.action === "done");
    const rules: string[] = req.alwaysProposal?.rules.length
      ? [...req.alwaysProposal.rules]
      : specialRule || escalated || modeSwitch
        ? [specialRule ?? PermissionEngine.suggestRule(tool, effectiveInput)]
        : [];
    if (rules.length === 0) {
      state.permReason = "user allow (no grantable rule — always unavailable)";
    } else {
      state.grantedRules = [...rules];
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
      const persistScope = alwaysPersistScope(state.decision);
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
    state.decision = "allow";
  } else if (state.decision === "allow") {
    state.permScope = "once";
    state.permReason = "user allow";
  } else if (state.decision === "deny") {
    state.permScope = "once";
    state.permReason =
      state.handlerErrorReason ??
      (state.permSource === "abort"
        ? "permission request aborted"
        : state.abortTurn
          ? "user deny & stop"
          : state.denyFeedback
            ? "user deny with feedback"
            : "user deny");
  }
  if (state.modeSwitchAlways) {
    try {
      deps.onModeSuggestionAlways?.(state.modeSwitchAlways === "project" ? "repo" : state.modeSwitchAlways === "user" ? "user" : "session");
    } catch {
      /* best-effort */
    }
  }
  await emit({ type: "status", status: "running" });
  return null;
}

/** Drive the interactive permission prompt path, including headless
 * auto-allow/deny when no host prompt handler is installed. */
async function runInteractivePermission(args: {
  ctx: PermissionResolutionContext;
  check: PermissionPreflight;
  state: PermissionResolutionState;
}): Promise<ToolExecResult | null> {
  const { ctx, check, state } = args;
  const { tc, deps, effectiveInput, tracer, toolSpan } = ctx;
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
    const planDone = tc.name === "plan" && (effectiveInput as { action?: unknown | undefined } | null)?.action === "done";
    state.decision = tc.name === "suggest_mode" || planDone ? "allow" : "deny";
    state.permSource = "headless";
    state.permScope = "once";
    state.permReason = state.decision === "allow" ? "headless mode-switch auto-allow" : "headless permission request denied";
  } else {
    const req = await requestInteractivePermission({
      ctx,
      check,
      state,
      onPermissionRequest: deps.onPermissionRequest,
    });
    const early = await applyInteractivePermissionGrant({ ctx, state, req });
    if (early) return early;
  }
  if (permSpan) {
    permSpan.attributes["codepilot.decision"] = state.decision;
    tracer.end(permSpan);
  }
  return null;
}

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
  predecided?: ToolPermissionOutcome | undefined;
  reviewEvidence?: (() => import("@codepilot/permissions/permissionClassifier.js").ReviewEvidence) | undefined;
  /** True when the resolution runs against a partial input still streaming
   * (path closed, content pending). The approval card must not render a
   * content preview — a diff computed from partial content would read as
   * complete. The reason text tells the reviewer where the real content is:
   * streaming live in the transcript. */
  streamingPartial?: boolean | undefined;
}): Promise<ToolPermissionOutcome> {
  const { tc, deps, tool, effectiveInput, emit, endToolSpan, tracer } = args;
  const toolSpan = args.toolSpan as { spanId: string } | undefined;
  // Permission check.
  const check = deps.permissions.preflightDetailed(tool, effectiveInput);
  if (args.predecided && (args.predecided.kind === "short" || check.decision !== "deny")) {
    return args.predecided;
  }
  const auditPolicyVersion = deps.permissions.policyAuditRevision;
  const ctx: PermissionResolutionContext = {
    tc,
    deps,
    tool,
    effectiveInput,
    emit,
    endToolSpan,
    tracer,
    toolSpan,
    reviewEvidence: args.reviewEvidence,
    streamingPartial: args.streamingPartial === true,
  };
  const state = createPermissionResolutionState();
  if (check.decision === "ask") {
    await applyPermissionCheckChain({ ctx, check, state });
    await resolveNonInteractiveAsk({ ctx, check, state });
  }
  // When the user picks Always on suggest_mode, stamp rememberAuto on the
  // mode_request block and notify the session (auto-accept + optional persist).
  if (check.decision === "ask" && !state.resolvedWithoutPrompt) {
    const early = await runInteractivePermission({ ctx, check, state });
    if (early) return { kind: "short", result: early };
  } else if (check.decision !== "ask") {
    // preflight returned a concrete allow/deny — carry it through. (A resolved
    // ask keeps the decision set by the non-interactive path above.)
    state.decision = check.decision;
    const ruleBacked = check.provenance.kind === "allow-rule" || check.provenance.kind === "deny-rule" || check.provenance.kind === "fallback-allow";
    state.permScope = ruleBacked ? "rule" : "policy";
    state.permSource = ruleBacked ? "rule" : "policy";
    state.permReason = check.reason;
  }

  if (state.permRecorded !== "always" && state.permRecorded !== "always-project" && state.permRecorded !== "always-user") {
    state.permRecorded = state.decision;
  }
  // Policy version the (final) permission decision was made under; a result
  // cached below is only replayed while the policy is still this version.
  const decidedPolicyVersion = deps.permissions.policyVersion;
  await emit(
    buildPermissionDecisionEvent({
      invocationId: tc.id,
      ...(state.interactiveRequestId ? { requestId: state.interactiveRequestId } : {}),
      toolCallId: tc.id,
      tool: tc.name,
      decision: state.decision === "deny" ? "deny" : "allow",
      source: state.permSource,
      scope: state.permScope,
      ...(state.permReason ? { reason: state.permReason } : {}),
      cause: check.provenance,
      matrixStep: check.matrixStep,
      policyVersion: auditPolicyVersion,
      toolInput: effectiveInput,
      ...(state.grantedRules ? { grantedRules: state.grantedRules } : {}),
      ...(state.classifierAudit ? { classifier: state.classifierAudit } : {}),
    }),
  );

  if (deps.hooks?.hasHooks("PostPermissionDecision")) {
    await deps.hooks
      .runPostPermissionDecision({
        tool: tc.name,
        decision: state.permRecorded,
        reason: state.permReason,
        scope: state.permScope,
        cause: check.provenance,
        input: effectiveInput,
      })
      .catch(() => undefined);
  }
  if (state.decision === "deny" && deps.hooks?.hasHooks("PermissionDenied")) {
    await deps.hooks
      .runPermissionDenied({
        tool: tc.name,
        input: effectiveInput,
        reason: state.permReason,
        scope: state.permScope,
        cause: check.provenance,
      })
      .catch(() => undefined);
  }

  if (state.decision === "deny") {
    endToolSpan(new Error(`permission denied for tool ${tc.name}`));
    // "Deny & stop": record the denial AND signal the loop to end the prompt.
    if (state.abortTurn) {
      return {
        kind: "short",
        result: {
          content: `The user denied \`${tc.name}\` and stopped the turn.`,
          isError: true,
          aborted: true,
          error: {
            code: "permission_denied",
            retryable: false,
            origin: "user",
          },
        },
      };
    }
    // Decline-with-feedback: hand the correction to the model so it can adapt
    // (e.g. edit a different file) instead of just seeing "denied". A
    // system-authored message (dont-ask / auto classifier) is already a complete
    // instruction and is surfaced verbatim; a human's correction is wrapped.
    if (state.denyFeedback && state.denyFeedback.trim().length > 0) {
      return {
        kind: "short",
        result: {
          content: state.denyFeedbackIsSystem
            ? state.denyFeedback.trim()
            : `The user declined \`${tc.name}\` and left this instruction: ${state.denyFeedback.trim()}\nFollow it instead of re-issuing the same call.`,
          isError: true,
          error: {
            code: "permission_denied",
            retryable: false,
            origin: "user",
          },
        },
      };
    }
    // A denied sandbox escalation is not a denied command: the model can
    // almost always still run it inside the jail, so say so explicitly —
    // headless runs otherwise dead-end on a refusal that was only ever
    // about stepping out of the sandbox.
    const escalationRecovery =
      check.provenance.kind === "escalation" ? " You may retry the same command without `escalate_sandbox` to run it inside the OS sandbox." : "";
    return {
      kind: "short",
      result: {
        content: permissionDenialContent(tc.name, state.permScope, state.permReason) + escalationRecovery,
        isError: true,
        error: {
          code: "permission_denied",
          retryable: false,
          origin: "permission",
        },
      },
    };
  }

  return {
    kind: "proceed",
    decidedPolicyVersion,
    modeSwitchAlways: state.modeSwitchAlways,
  };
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
