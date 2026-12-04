// Single-tool execution for the agent loop: runOneTool covers permission
// checks, PreToolUse/PostToolUse hooks, doom-loop detection, Zod validation,
// and telemetry spans.

import { randomUUID } from "node:crypto";
import { resolveWireModel } from "../providers/virtualModels.js";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { validateToolOutput, type ToolContext } from "../tools/types.js";
import type {
  AgentDeps,
  AgentRunInput,
} from "./agent-types.js";
import type {
  AgentMode,
  Event,
  ToolUseBlock,
  ToolErrorInfo,
} from "../types.js";
import { filterToolsByMode } from "../tools/modes.js";
import { executeLeafTool } from "../tools/executeLeaf.js";
import { invocationForTool } from "../tools/toolInvocation.js";
import { PermissionEngine } from "../permissions/permissions.js";
import { isReadOnlyCommand } from "../permissions/commandSafety.js";
import type { HookEngine } from "../hooks/hooks.js";
import { DoomLoopDetector } from "./doomLoop.js";
import { redactSecrets } from "../permissions/redact.js";
import { capabilitiesForModel, estimateTokens, lookupContextWindow } from "../compaction/tokens.js";
import { estimateEventTokens } from "../compaction/compaction.js";
import { getTracer } from "../telemetry/telemetry.js";

// --- Token estimate helper --------------------------------------------------

/** Compute a running session-level token estimate and notify the host.
 * Called after every assistant turn so the session layer can decide
 * whether to compact or write a checkpoint. */
export function emitTokenEstimateIfNeeded(
  deps: AgentDeps,
  input: AgentRunInput,
  produced: Event[],
  turn: number,
): void {
  if (!deps.onTokenEstimate) return;
  const all = [...input.history, ...produced];
  // Use the canonical estimator (compaction.ts) so the session-level estimate
  // matches the compaction and checkpoint gates.
  const tokens = estimateEventTokens(all, estimateTokens);
  let turns = 0;
  for (const e of all) {
    if (e.type === "message" && e.role === "user") turns++;
  }
  const wireModel = resolveWireModel(deps.config, deps.provider.defaultModel);
  const window =
    deps.config.contextWindow ??
    lookupContextWindow(wireModel, undefined, capabilitiesForModel(deps.config, wireModel)).contextWindow;
  try {
    deps.onTokenEstimate({ tokens, turns, window });
  } catch {
 /* never let a listener throw */
  }
 // Touch `turn` to keep the parameter used when we add per-turn thresholds.
  void turn;
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

/** Best-effort size of a tool input for telemetry attributes. */
function safeInputSize(input: unknown): number {
  try {
    return JSON.stringify(input ?? null)?.length ?? 0;
  } catch {
    return 0;
  }
}

export interface ToolExecResult {
  content: string;
  isError: boolean;
  artifactRef?: string;
  blocks?: import("../types.js").ContentBlock[];
  images?: { mediaType: string; base64: string }[];
 /** Set when the user chose "deny & stop": the whole prompt/turn should end
  * cleanly after recording this (denied) result, with no further model turns.
  * The agent loop treats it like a user Stop, but the session is not cleared. */
  aborted?: boolean;
  error?: ToolErrorInfo;
}

/** Combine run-level and scheduler-level abort signals into one signal. */
function mergeAbortSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

/** Validate a cached read_file replay against the file metadata recorded when
 * the original read ran. */
async function readFileCacheFresh(input: unknown, deps: AgentDeps): Promise<boolean> {
  try {
    if (!input || typeof input !== "object") return false;
    const path = (input as { path?: unknown }).path;
    if (typeof path !== "string" || path.length === 0 || !deps.fileObservations) return false;
    const abs = resolve(deps.cwd, path);
    const observed = deps.fileObservations.get(abs);
    if (!observed) return false;
    const current = await stat(abs);
    return Math.abs(current.mtimeMs - observed.mtimeMs) <= 1 && current.size === observed.size;
  } catch {
    return false;
  }
}

/** Execute a single tool call: permission → PreToolUse hooks → Zod validation
 * → execution → PostToolUse hooks → doom-loop warning. Returns result content
 * plus metadata the caller merges into the transcript. */
export async function runOneTool(
  tc: ToolUseBlock,
  deps: AgentDeps,
  emit: (e: Event) => Promise<void>,
  mode: AgentMode = "agent",
  doomLoop?: DoomLoopDetector,
  toolSignal?: AbortSignal,
  reviewEvidence?: () => import("../permissions/permissionClassifier.js").ReviewEvidence,
): Promise<ToolExecResult> {
  const beganAt = Date.now();
  const invocation = invocationForTool(deps.tools.get(tc.name));
  const emitLifecycle = async (
    phase: "started" | "finished",
    outcome?: { ok: boolean; error?: ToolErrorInfo },
  ): Promise<void> => {
    try {
      await emit({
        type: "tool_invocation",
        invocationId: tc.id,
        name: tc.name,
        phase,
        invocation,
        ...(outcome?.ok !== undefined ? { ok: outcome.ok } : {}),
        ...(outcome?.error ? { error: outcome.error } : {}),
        ...(phase === "finished" ? { durationMs: Date.now() - beganAt } : {}),
      });
    } catch {
      // Invocation audit must never change tool execution semantics.
    }
  };
  const auditingEmit = async (e: Event): Promise<void> => {
    await emit(e);
    if (e.type === "tool_started" && e.toolCallId === tc.id) {
      await emitLifecycle("started");
    }
  };
  try {
    const result = await runOneToolImpl(
      tc,
      deps,
      auditingEmit,
      mode,
      doomLoop,
      toolSignal,
      reviewEvidence,
    );
    await emitLifecycle("finished", { ok: result.isError !== true, error: result.error });
    return result;
  } catch (err) {
    await emitLifecycle("finished", {
      ok: false,
      error: { code: "tool_crash", retryable: false, origin: "runtime" },
    });
    throw err;
  }
}

async function runOneToolImpl(
  tc: ToolUseBlock,
  deps: AgentDeps,
  emit: (e: Event) => Promise<void>,
  mode: AgentMode = "agent",
  doomLoop?: DoomLoopDetector,
  toolSignal?: AbortSignal,
  reviewEvidence?: () => import("../permissions/permissionClassifier.js").ReviewEvidence,
): Promise<ToolExecResult> {
  const effectiveSignal = mergeAbortSignals(deps.signal, toolSignal);
 // Telemetry: one child span per tool call (no-op when disabled).
  const tracer = getTracer();
  const toolSpan = tracer.enabled
    ? tracer.startSpan("codepilot.tool_call", {
        parentSpanId: deps.parentSpan?.spanId,
        attributes: {
          "codepilot.tool_name": tc.name,
          "codepilot.tool_input_size": safeInputSize(tc.input),
        },
      })
    : undefined;
  const endToolSpan = (err?: Error): void => {
    if (!toolSpan) return;
    if (err) tracer.recordError(toolSpan, err);
    tracer.end(toolSpan);
  };

  const tool = deps.tools.get(tc.name);
  if (!tool) {
    endToolSpan(new Error(`unknown tool: ${tc.name}`));
    return {
      content: `unknown tool: ${tc.name}`,
      isError: true,
      error: { code: "unknown_tool", retryable: false, origin: "runtime" },
    };
  }

 // Mode gating: the tools array is session-monotonic, so chat/plan may still
 // *see* schemas from an earlier agent turn — this deny is the real boundary.
 // Also covers in-flight calls after a mid-run mode switch.
  const visible = filterToolsByMode([tool], mode);
  if (visible.length === 0) {
    endToolSpan(new Error(`tool ${tc.name} is not allowed in ${mode} mode`));
    return {
      content: `tool ${tc.name} is not allowed in ${mode} mode`,
      isError: true,
      error: { code: "permission_denied", retryable: false, origin: "permission" },
    };
  }

 // Tool-authored normalization runs before repetition checks and permission
 // preflight so every later decision sees the same effective arguments.
  let preparedInput: unknown = tc.input;
  if (tool.prepareArguments) {
    try {
      const next = tool.prepareArguments(tc.input);
      if (next !== undefined) preparedInput = next;
    } catch {
      preparedInput = tc.input;
    }
  }

 // Doom-loop detection: refuse after repeated identical calls.
  let effectiveInput: unknown = preparedInput;
  let doomLoopPreWarn = "";
  if (doomLoop) {
    const dl = doomLoop.check(tc.name, effectiveInput);
    // Telemetry: record which layer fired (if any) with the tool name and the
    // exact-repetition count, so operators can audit false positives and tune
    // thresholds. A zero-context control event — never shown to the model.
    if (dl.kind) {
      await emit({ type: "doom_loop", kind: dl.kind, tool: tc.name, count: dl.count });
    }
    if (dl.refuse) {
      endToolSpan(new Error(dl.message));
      return {
        content: dl.message,
        isError: true,
        error: { code: "repetition_refused", retryable: false, origin: "runtime" },
      };
    }
    if (dl.warn && dl.message) doomLoopPreWarn = dl.message;
 // Idempotent-call de-duplication: if this exact (tool, input) already
  // succeeded earlier in the run, replay the cached result. A short prefix
  // tells the model this is a replay so it doesn't keep asking.
    // Keyed on the permission policy version: any rule / mode / boundary /
    // sandbox / model change since the result was cached is a miss, so the call
    // goes through preflight again instead of replaying a stale allow.
    const policyVersion = deps.permissions.policyVersion;
    const cached = doomLoop.cachedResult(tc.name, effectiveInput, policyVersion);
    if (cached && (tc.name !== "read_file" || (await readFileCacheFresh(effectiveInput, deps)))) {
      endToolSpan();
      const kind = doomLoop.cachedResultKind(tc.name, effectiveInput, policyVersion);
 // State facts, not commands. The window slice (when path-keyed) is already
 // applied by cachedResult.
      const prefix =
        kind === "path"
          ? `[dedup: served from cache — read_file(same path) ran earlier in this run ` +
            `and its mtime/size still match. The body below is the requested window. ` +
            `Full text: read_artifact${cached.artifactRef ? ` ${cached.artifactRef}` : ""}.]\n\n`
          : `[dedup: served from cache — an identical ${tc.name} call ran earlier in this ` +
            `run and its mtime/size still match. The result below is reused.]\n\n`;
      return {
        content: prefix + cached.content,
        isError: false,
 // Deliberately no artifactRef: the replay text is derived, and letting
 // it flow into artifact stores would persist the dedup banner into
 // supposedly-pristine file bodies (observed as read_artifact poison).
        artifactRef: undefined,
      };
    }
  }

 // Permission check.
  const check = deps.permissions.preflightDetailed(tool, effectiveInput);
  let decision: import("../types.js").PermissionDecision = "allow";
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
  let permScope: "once" | "session" | "project" | "auto" | "rule" = "once";
  /** Decision as recorded for audit before always→allow normalization. */
  let permRecorded: string = "allow";
  if (check.decision === "ask") {
 // Non-interactive permission modes resolve a would-be prompt without the UI.
  // `dont-ask` denies every ask; `auto` routes SOFT asks to a background
  // classifier but HARD-floor asks still prompt.
    const permMode = deps.permissions.getMode();
    if (permMode === "dont-ask") {
      decision = "deny";
      permScope = "auto";
      permReason = "dont-ask mode";
      if (deps.config.dontAskFeedback !== false) {
        denyFeedback =
          `This session is configured to run without permission prompts (dont-ask mode). ` +
          `\`${tc.name}\` has no matching allow rule, so it was refused. ` +
          `Work with what is already permitted, or report that an allow rule is needed.`;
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
      const { buildClassificationInput } = await import("../permissions/permissionClassifier.js");
      const { primaryArgOf } = await import("../permissions/permissions.js");
      const verdict = await deps.permissionClassifier
        .classify(
          buildClassificationInput(
            tool,
            primaryArgOf(tc.name, effectiveInput),
            deps.cwd,
            req.reason,
            reviewEvidence?.(),
          ),
          deps.signal,
        )
        .catch(() => ({ decision: "uncertain" as const }));
      if (classifySpan) {
        classifySpan.attributes["codepilot.decision"] = verdict.decision;
        tracer.end(classifySpan);
      }
      if (verdict.decision === "allow") {
        deps.permissions.recordClassifierVerdict(false);
        decision = "allow";
        permScope = "auto";
        permReason = "classifier allow";
        resolvedWithoutPrompt = true;
      } else if (verdict.decision === "deny") {
        deps.permissions.recordClassifierVerdict(true);
        decision = "deny";
        permScope = "auto";
        permReason = verdict.reason;
        denyFeedback =
          `Auto-permission classifier refused \`${tc.name}\`: ${verdict.reason} ` +
          `Adjust the approach instead of re-issuing the same call.`;
        denyFeedbackIsSystem = true;
        resolvedWithoutPrompt = true;
      } else {
        // uncertain → reset the streak (not a denial) and fall through to a prompt.
        deps.permissions.recordClassifierVerdict(false);
      }
    }
  }
  // When the user picks Always on suggest_mode, stamp rememberAuto on the
  // mode_request block and notify the session (auto-accept + optional persist).
  let modeSwitchAlways: false | "session" | "project" = false;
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
    } else {
      await emit({ type: "status", status: "waiting_permission" });
      const reqId = `perm_${randomUUID()}`;
      const req = deps.permissions.buildRequest(reqId, tool, effectiveInput);
      // bash_kill / write_stdin only pass job_id — attach the real command
      // so the approval UI is not opaque JSON.
      await deps.permissions.enrichForDisplay(req, deps.cwd).catch(() => undefined);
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
      try {
        // Stop must unblock this wait; otherwise the prompt never finishes
        // and the follow-up queue cannot drain.
        const resolution = await racePermissionWithAbort(
          deps.onPermissionRequest(req),
          deps.signal,
        );
        if (typeof resolution === "string") {
          decision = resolution;
        } else if (resolution.decision === "abort") {
          // "Deny & stop": refuse this call and end the whole prompt/turn.
          decision = "deny";
          abortTurn = true;
        } else {
          // Decline-with-feedback: a deny carrying a correction message.
          decision = "deny";
          denyFeedback = resolution.feedback;
        }
      } catch (err) {
        decision = "deny";
        void err;
      }
      if (decision !== "deny" && req.sandboxExpand && deps.expandSandboxWritable) {
 // Allow once → session-only root; Always (either scope) → also persist
 // writablePaths so the folder grant survives beyond this session.
        try {
          await deps.expandSandboxWritable(req.sandboxExpand.path, {
            persist: decision === "always" || decision === "always-project",
          });
        } catch (err) {
          endToolSpan(
            new Error(
              `failed to expand sandbox writable path: ${(err as Error).message}`,
            ),
          );
          return {
            content:
              `failed to expand sandbox writable path ` +
              `${req.sandboxExpand.path}: ${(err as Error).message}`,
            isError: true,
            error: { code: "sandbox_denied", retryable: false, origin: "sandbox" },
          };
        }
      }
      if (decision === "always" || decision === "always-project") {
        permScope = decision === "always-project" ? "project" : "session";
        permReason =
          decision === "always-project"
            ? "user always-project grant"
            : "user always (session) grant";
        permRecorded = decision;
        if (tc.name === "suggest_mode") {
          modeSwitchAlways = decision === "always-project" ? "project" : "session";
        }
 // Narrow the grant to a session-scoped rule covering THIS invocation (e.g.
      // "bash(npm test *)") rather than allowing every call to this tool. deny
      // rules still override — checked first in preflight, absolute even under yolo.
        // Narrow the grant to a session-scoped rule covering THIS invocation
        // (e.g. "bash(npm test *)") — same pattern-scoped Always as peers /
        // ordinary bash. deny rules still override.
        // A domain-gated network call grants its host (`web_fetch(domain:x)`),
        // resolved by the engine with this session's search config.
        const rule = req.networkDomain?.rule ?? PermissionEngine.suggestRule(tool, effectiveInput);
        const escalated = !!req.sandboxEscalation;
        if (escalated) {
          // Jail-drop Always: escalation-scoped session grant only (same
          // pattern as sandboxed Always). Do not persist to project config.
          deps.permissions.addSessionEscalationRule(rule);
        } else {
          deps.permissions.addSessionRule(rule, "allow");
          // "always-project" also persists the SAME narrowed rule to the project
          // config so it auto-applies in future sessions. Best-effort: a write
          // failure must not fail the tool call — the session grant above already
          // covers the rest of this session.
          if (decision === "always-project") {
            try {
              const { persistRule } = await import("../permissions/permissions.js");
              await persistRule(deps.cwd, rule, "allow", "repo");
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
        permReason = abortTurn
          ? "user deny & stop"
          : denyFeedback
            ? "user deny with feedback"
            : "user deny";
      }
      if (modeSwitchAlways) {
        try {
          deps.onModeSuggestionAlways?.(modeSwitchAlways === "project");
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
    permScope = "rule";
    permReason = check.reason;
  }

  if (permRecorded !== "always" && permRecorded !== "always-project") {
    permRecorded = decision;
  }
  // Policy version the (final) permission decision was made under; a result
  // cached below is only replayed while the policy is still this version.
  const decidedPolicyVersion = deps.permissions.policyVersion;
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
      return {
        content: `The user denied \`${tc.name}\` and stopped the turn.`,
        isError: true,
        aborted: true,
        error: { code: "permission_denied", retryable: false, origin: "user" },
      };
    }
    // Decline-with-feedback: hand the correction to the model so it can adapt
    // (e.g. edit a different file) instead of just seeing "denied". A
    // system-authored message (dont-ask / auto classifier) is already a complete
    // instruction and is surfaced verbatim; a human's correction is wrapped.
    if (denyFeedback && denyFeedback.trim().length > 0) {
      return {
        content: denyFeedbackIsSystem
          ? denyFeedback.trim()
          : `The user declined \`${tc.name}\` and left this instruction: ${denyFeedback.trim()}\n` +
            `Follow it instead of re-issuing the same call.`,
        isError: true,
        error: { code: "permission_denied", retryable: false, origin: "user" },
      };
    }
    return {
      content: `permission denied for tool ${tc.name}`,
      isError: true,
      error: { code: "permission_denied", retryable: false, origin: "permission" },
    };
  }

 // PreToolUse hooks: user-configured blockers (exit 2 = block) + input
 // rewriting (JSON `{"updatedInput": {...}}` replaces the tool input).
  if (deps.hooks?.hasHooks("PreToolUse")) {
    const pre = await deps.hooks.runPreToolUse(tc.name, effectiveInput);
    if (pre.action === "block") {
      endToolSpan(new Error(`blocked by PreToolUse hook: ${pre.reason}`));
      return {
        content: `blocked by PreToolUse hook: ${pre.reason}`,
        isError: true,
        error: { code: "hook_blocked", retryable: false, origin: "hook" },
      };
    }
 // Input rewriting: a hook may return updatedInput to modify the
 // arguments before execution. The replacement must be a
 // valid object; we re-validate below.
    if (pre.updatedInput !== undefined) {
      effectiveInput = pre.updatedInput;
    }
  }

  // Validate input via Zod. A validation failure is returned as a tool error
  // so the model can self-correct.
  let parsed: unknown = effectiveInput;
  const safe = tool.inputSchema.safeParse(effectiveInput);
  if (!safe.success) {
    const issues = safe.error.issues
      .slice(0, 5)
      .map((i) => `  - ${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("\n");
    endToolSpan(new Error(`invalid arguments for tool ${tc.name}`));
    return {
      content:
        `invalid arguments for tool ${tc.name}:\n${issues}\n` +
        `Fix the arguments and call the tool again.`,
      isError: true,
      error: { code: "validation_failed", retryable: true, origin: "runtime" },
    };
  }
  parsed = safe.data;

  const ctx: ToolContext = {
    cwd: deps.cwd,
    sessionId: deps.sessionId,
    signal: effectiveSignal,
    artifact: async (blob, hint) =>
      // Redact secrets before anything reaches disk. Text blobs spilled by
      // tools (spillHeadTail and friends) would otherwise persist raw
      // credentials into `.codepilot/artifacts`, replayable via read_artifact.
      // Binary blobs (Uint8Array) are passed through unchanged.
      deps.artifacts.write(
        typeof blob === "string" ? redactSecrets(blob, deps.redactPatterns) : blob,
        hint,
      ),
    readArtifact: async (ref) => deps.artifacts.read(ref),
    sandbox: deps.sandbox,
    askUser: deps.onAskUser,
    diagnosticsProvider: deps.diagnosticsProvider,
    config: deps.config,
    subagentDepth: deps.subagentDepth ?? 0,
 // Auxiliary events go to the host directly rather than through the
 // loop's `emit`: they must not land in the run's `produced` array,
 // which the loop indexes positionally when attaching tool_result
 // blocks to the assistant message.
    emitEvent: deps.onEvent ? (e) => deps.onEvent!(e) : undefined,
    toolCallId: tc.id,
    deliveryRoots: deps.deliveryRoots,
    scratchDir: deps.scratchDir,
    projectStateDir: deps.projectStateDir,
    addDeliveryRoot: deps.addDeliveryRoot,
    expandSandboxWritable: deps.expandSandboxWritable,
    observeFile: deps.fileObservations
      ? (p, s, h, w) => {
          deps.compactedDroppedPaths?.delete(p);
          deps.fileObservations!.observe(p, s, h, w);
        }
      : undefined,
    isCompactedDroppedPath: deps.compactedDroppedPaths
      ? (p) => deps.compactedDroppedPaths!.has(p)
      : undefined,
    isUnchangedRead: deps.fileObservations
      ? (p, w, s) => deps.fileObservations!.isUnchangedRead(p, w, s)
      : undefined,
    checkFileFresh: deps.fileObservations
      ? (p, s, h, opts) => deps.fileObservations!.checkFresh(p, s, h, opts)
      : undefined,
    reobserveFile: deps.fileObservations
      ? (p, s, h) => deps.fileObservations!.reobserveAfterWrite(p, s, h)
      : undefined,
    postWrite: deps.postWrite,
    agentMode: mode,
  };
  // Nested code_mode helpers + tools.call — full permission path, no separate
  // tool_started transcript entries (outer code_mode owns the turn).
  ctx.callDeferredTool = async (name, args) =>
    executeLeafTool(name, args, {
      tools: deps.tools,
      mode,
      permissions: deps.permissions,
      hooks: deps.hooks,
      onPermissionRequest: deps.onPermissionRequest,
      ctx,
      signal: effectiveSignal,
    });

  // Mark the call as started: permission is granted, PreToolUse hooks passed,
  // and input validated — execution is now imminent. If the process is killed
  // from here on, crash recovery sees this marker and seals the orphan as
  // "outcome unknown" rather than "never started" (a call killed while still
  // waiting on permission has no marker and is safe to retry).
  await emit({ type: "tool_started", toolCallId: tc.id, name: tc.name, invocation: invocationForTool(tool) });

  try {
    const result = validateToolOutput(tool, await tool.execute(parsed as never, ctx));
    let content = result.content;
 // Doom-loop warning (post-execution). Do NOT call doomLoop.check again —
    // the pre-execution check already recorded this call. Peek the current
    // count without incrementing to decide whether to warn.
    if (doomLoop) {
      const count = doomLoop.peekCount(tc.name, tc.input);
      if (count >= DoomLoopDetector.WARN_THRESHOLD) {
        content = `[doom_loop warning: you've called ${tc.name} with this exact input ${count} times. If previous calls didn't help, STOP and try a different approach.]\n\n${content}`;
      } else if (doomLoopPreWarn) {
        content = `[${doomLoopPreWarn}]\n\n${content}`;
      }
    }
 // PostToolUse hooks: a hook may REPLACE the result text (redact/sanitize),
 // and/or append feedback for the model. Replacement happens first so
 // feedback is appended to the rewritten text.
    if (deps.hooks?.hasHooks("PostToolUse")) {
      const post = await deps.hooks.runPostToolUse(
        tc.name,
        effectiveInput,
        content,
        result.isError === true,
      );
      if (post.updatedResult !== undefined) content = post.updatedResult;
      if (post.feedback) content += `\n\n[hook feedback]\n${post.feedback}`;
    }
    if (result.isError === true && deps.hooks?.hasHooks("PostToolUseFailure")) {
      const fail = await deps.hooks
        .runPostToolUseFailure(tc.name, effectiveInput, content)
        .catch(() => null);
      if (fail) {
        if (fail.updatedResult !== undefined) content = fail.updatedResult;
        if (fail.feedback) content += `\n\n[hook feedback]\n${fail.feedback}`;
      }
    }
    if (result.isError === true)
      endToolSpan(new Error(`tool ${tc.name} returned an error`));
    else endToolSpan();
    if (doomLoop && didMutateWorkspace(tc.name, tool.permission, effectiveInput, result.isError === true)) {
      doomLoop.noteMutation();
    }
 // Cache successful idempotent reads so a later identical call can replay.
    if (doomLoop && result.isError !== true) {
      doomLoop.recordResult(
        tc.name,
        effectiveInput,
        {
          content,
          artifactRef: result.artifactRef,
          isError: false,
        },
        decidedPolicyVersion,
      );
 // Remember which questions were answered, so re-asking the same question
 // (even reworded) is refused next time — the info is already in hand.
      if (tc.name === "ask_user_question") {
        doomLoop.markQuestionsAnswered(tc.input);
      }
    }
    let blocks = result.blocks;
    if (modeSwitchAlways && tc.name === "suggest_mode" && blocks) {
      blocks = blocks.map((b) => {
        if (b.type !== "text") return b;
        try {
          const parsed = JSON.parse(b.text) as Record<string, unknown>;
          if (parsed.type === "mode_request") {
            return {
              type: "text" as const,
              text: JSON.stringify({ ...parsed, rememberAuto: true }),
            };
          }
        } catch {
          /* leave as-is */
        }
        return b;
      });
    }
    return {
      content,
      isError: result.isError === true,
      artifactRef: result.artifactRef,
      blocks,
      images: result.images,
    };
  } catch (err) {
    endToolSpan(err as Error);
    let content = `tool ${tc.name} threw: ${(err as Error).message}`;
    if (deps.hooks?.hasHooks("PostToolUseFailure")) {
      const fail = await deps.hooks
        .runPostToolUseFailure(tc.name, effectiveInput, content)
        .catch(() => null);
      if (fail) {
        if (fail.updatedResult !== undefined) content = fail.updatedResult;
        if (fail.feedback) content += `\n\n[hook feedback]\n${fail.feedback}`;
      }
    }
    return {
      content,
      isError: true,
      error: { code: "tool_crash", retryable: false, origin: "tool" },
    };
  }
}

/** Resolve with the permission decision, or `"deny"` as soon as `signal` aborts. */
function racePermissionWithAbort(
  pending: Promise<import("../types.js").PermissionResolution>,
  signal: AbortSignal | undefined,
): Promise<import("../types.js").PermissionResolution> {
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

const ATOMIC_WRITE_TOOLS = new Set(["write_file", "edit_file", "apply_patch", "notebook_edit"]);

export function didMutateWorkspace(
  toolName: string,
  permission: string,
  input: unknown,
  isError: boolean,
): boolean {
  if (permission === "read") return false;
  if (isError && ATOMIC_WRITE_TOOLS.has(toolName)) return false;
  if (toolName === "bash") {
    const cmd = input && typeof input === "object" ? (input as { command?: unknown }).command : undefined;
    if (typeof cmd === "string" && isReadOnlyCommand(cmd)) return false;
  }
  return true;
}

export { redactSecrets };
export type { HookEngine };
