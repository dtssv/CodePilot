// Single-tool execution for the agent loop: runOneTool covers permission
// checks, PreToolUse/PostToolUse hooks, doom-loop detection, Zod validation,
// and telemetry spans.

import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { estimateEventTokens } from "@codepilot/context/compaction.js";
import { capabilitiesForModel, estimateTokens, lookupContextWindow } from "@codepilot/context/tokens.js";
import type { ToolErrorInfo, ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import { alwaysPersistScope, isAlwaysGrant, normalizePermissionResolution } from "@codepilot/contracts/permissionResolution.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { AgentDeps, ToolExecResult } from "@codepilot/kernel/agentTypes.js";
import { cancelledBeforeStartResult, signalAborted } from "@codepilot/kernel/cancelTree.js";
import { DoomLoopDetector } from "@codepilot/kernel/doomLoop.js";
import { filterToolsByMode } from "@codepilot/kernel/modes.js";
import { invocationForTool } from "@codepilot/kernel/toolInvocation.js";
import { ToolTimeoutError, withToolTimeout } from "@codepilot/kernel/toolTimeout.js";
import { effectiveToolInterrupt, invalidInputContent, type ToolContext, validateToolOutput } from "@codepilot/kernel/types.js";
import { isSearchActivatableTool } from "@codepilot/kernel/wirePolicy.js";
import { effectiveBashCwd, isReadOnlyCommand } from "@codepilot/permissions/commandSafety.js";
import { resolveReasoningReplayPolicy } from "@codepilot/providers/activeProvider.js";
import { getTracer } from "@codepilot/telemetry/telemetry.js";
import { resolveToolPermission, type ToolPermissionOutcome } from "./agentToolPermission.js";
import { boundProviderCall, boundWireModel } from "./providerCall.js";
import { redactForTranscript } from "./redaction.js";
import { finalizeToolResultText } from "./toolResultFinalize.js";

export type { ToolExecResult } from "@codepilot/kernel/agentTypes.js";

// --- Token estimate helper --------------------------------------------------

type ReplayPolicy = ReturnType<typeof resolveReasoningReplayPolicy>;

interface TokenEstimateState {
  historyRef: readonly Event[];
  historyLen: number;
  historyLast: Event | undefined;
  producedRef: readonly Event[];
  producedLen: number;
  producedLast: Event | undefined;
  replayKey: ReplayPolicy;
  tokens: number;
  turns: number;
}

const tokenEstimateStates = new WeakMap<object, TokenEstimateState>();

function countUserTurns(events: readonly Event[]): number {
  let turns = 0;
  for (const e of events) {
    if (e.type === "message" && e.role === "user") turns++;
  }
  return turns;
}

function estimateIncrement(
  previous: TokenEstimateState | undefined,
  history: readonly Event[],
  produced: readonly Event[],
  replay: ReplayPolicy,
): { tokens: number; turns: number } | undefined {
  if (!previous || previous.replayKey !== replay) return undefined;
  if (previous.historyRef !== history || history.length < previous.historyLen) return undefined;
  if (previous.historyLen > 0 && history[previous.historyLen - 1] !== previous.historyLast) return undefined;
  if (previous.producedRef !== produced || produced.length < previous.producedLen) return undefined;
  if (previous.producedLen > 0 && produced[previous.producedLen - 1] !== previous.producedLast) return undefined;
  const addedHistory = history.slice(previous.historyLen);
  const addedProduced = produced.slice(previous.producedLen);
  if (addedHistory.length === 0 && addedProduced.length === 0) {
    return { tokens: previous.tokens, turns: previous.turns };
  }
  const added = [...addedHistory, ...addedProduced];
  // Current-turn replay drops older reasoning when a new user message opens
  // the current turn, so that case needs a fresh full estimate.
  if (replay === "current-turn" && added.some((e) => e.type === "message" && e.role === "user")) return undefined;
  return {
    tokens: previous.tokens + estimateEventTokens(added, estimateTokens, replay),
    turns: previous.turns + countUserTurns(added),
  };
}

/** Compute a running session-level token estimate and notify the host.
 * Called after every assistant turn so the session layer can decide
 * whether to compact or write a checkpoint. */
export function emitTokenEstimateIfNeeded(deps: AgentDeps, history: readonly Event[], produced: readonly Event[], turn: number): void {
  if (!deps.onTokenEstimate) return;
  // Use the canonical estimator (compaction.ts) so the session-level estimate
  // matches the compaction and checkpoint gates.
  const replay = resolveReasoningReplayPolicy(deps.provider, capabilitiesForModel(deps.config, boundWireModel(deps, deps.provider))?.reasoningReplay);
  const previous = tokenEstimateStates.get(deps);
  let estimate = estimateIncrement(previous, history, produced, replay);
  if (!estimate) {
    const all = [...history, ...produced];
    estimate = {
      tokens: estimateEventTokens(all, estimateTokens, replay),
      turns: countUserTurns(all),
    };
  }
  const { tokens, turns } = estimate;
  tokenEstimateStates.set(deps, {
    historyRef: history,
    historyLen: history.length,
    historyLast: history[history.length - 1],
    producedRef: produced,
    producedLen: produced.length,
    producedLast: produced[produced.length - 1],
    replayKey: replay,
    tokens,
    turns,
  });
  const preparedCall = boundProviderCall(deps, deps.provider);
  const wireModel = boundWireModel(deps, deps.provider);
  const window =
    deps.config.contextWindow ??
    preparedCall?.contextWindow ??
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

/** Backstop for the model-visible tool result text. Tools spill their own
 * large output at tighter thresholds; this ceiling exists so a tool that does
 * not cannot push unbounded text into the context. Over the limit the full
 * body spills to the artifact store (secret-redacting path) and the inline
 * view keeps a bounded head+tail. */

/** Combine run-level and scheduler-level abort signals into one signal. */
function mergeAbortSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

/** Validate a cached read_file replay against the file metadata recorded when
 * the original read ran. */
async function readFileCacheFresh(input: unknown, deps: AgentDeps): Promise<boolean> {
  try {
    if (!input || typeof input !== "object") return false;
    const path = (input as { path?: unknown | undefined }).path;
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
  reviewEvidence?: () => import("@codepilot/permissions/permissionClassifier.js").ReviewEvidence,
  predecidedPermissions?: Map<string, ToolPermissionOutcome>,
): Promise<ToolExecResult> {
  const beganAt = Date.now();
  const invocation = invocationForTool(deps.tools.get(tc.name));
  const emitLifecycle = async (phase: "started" | "finished", outcome?: { ok: boolean; error?: ToolErrorInfo | undefined }): Promise<void> => {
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
    const result = await runOneToolImpl(tc, deps, auditingEmit, mode, doomLoop, toolSignal, reviewEvidence, predecidedPermissions);
    await emitLifecycle("finished", {
      ok: result.isError !== true,
      error: result.error,
    });
    return result;
  } catch (err) {
    await emitLifecycle("finished", {
      ok: false,
      error: { code: "tool_crash", retryable: false, origin: "runtime" },
    });
    throw err;
  }
}

/** Repetition gate and idempotent-replay short-circuit for one tool call.
 * `short` carries the refusal or replayed result when the call must not
 * execute; otherwise the model-visible warning prefix rides along. */
/** Build the per-call ToolContext. Constructed fresh for every tool call:
 * the instruction-injection closure carries per-call dedupe state, and the
 * escalation bridge closes over this call's signal and review evidence. */
function buildToolContext(
  deps: AgentDeps,
  tc: ToolUseBlock,
  mode: AgentMode,
  effectiveSignal: ToolContext["signal"],
  toolSpan: ToolContext["span"],
  reviewEvidence?: () => import("@codepilot/permissions/permissionClassifier.js").ReviewEvidence,
): ToolContext {
  const activatedToolNames = deps.activatedToolNames;
  return {
    cwd: deps.cwd,
    sessionId: deps.sessionId,
    signal: effectiveSignal,
    span: toolSpan,
    artifact: async (blob, hint) =>
      // Redact secrets before anything reaches disk. Text blobs spilled by
      // tools (spillHeadTail and friends) would otherwise persist raw
      // credentials into `.codepilot/artifacts`, replayable via read_artifact.
      // Binary blobs (Uint8Array) are passed through unchanged.
      deps.artifacts.write(typeof blob === "string" ? redactForTranscript(deps, blob) : blob, hint),
    readArtifact: async (ref) => deps.artifacts.read(ref),
    sandbox: deps.sandbox,
    networkEgress: deps.networkEgress,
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
    evaluateSandboxEscalation: async (escReq) => {
      const { evaluateSandboxEscalation } = await import("@codepilot/permissions/bashEscalation.js");
      const { sandboxEscalationPermissionInput, writeDenialFolderGrant } = await import("@codepilot/permissions/permissionRequestBuilder.js");
      const bashTool = deps.tools.get("bash");
      const requestHuman =
        deps.onPermissionRequest && bashTool
          ? async (
              command: string,
              justification: string,
              scope: import("@codepilot/contracts/permissions.js").SandboxEscalationScope,
            ): Promise<"allow" | "always" | "deny"> => {
              const reqId = `perm_esc_${randomUUID()}`;
              // A denied write is a capability gap, not a command-risk ask:
              // offer the same folder grant as file-write tools so once/session/
              // project/global choices update the sandbox writable roots.
              if (scope.denialKind === "write" && scope.target) {
                const folderGrant = writeDenialFolderGrant(scope.target, deps.cwd);
                if (folderGrant) {
                  const permReq = deps.permissions.buildRequest(reqId, bashTool, { command, justification }, undefined, { sandboxExpand: folderGrant });
                  if (justification) permReq.reason = `${permReq.reason} ${justification}`;
                  await deps.permissions.enrichForDisplay(permReq, deps.cwd).catch(() => undefined);
                  try {
                    const resolution = await deps.onPermissionRequest!(permReq);
                    const answer = normalizePermissionResolution(resolution);
                    if (answer.decision === "deny") return "deny";
                    if (answer.decision !== "allow" && !isAlwaysGrant(answer.decision)) return "deny";
                    if (deps.expandSandboxWritable) {
                      const persistScope = alwaysPersistScope(answer.decision);
                      try {
                        await deps.expandSandboxWritable(folderGrant.path, {
                          persist: persistScope !== undefined,
                          ...(persistScope ? { persistScope } : {}),
                        });
                      } catch (err) {
                        await deps.onEvent?.({
                          type: "system_notice",
                          id: `perm_expand_failed_${randomUUID()}`,
                          kind: "sandbox_expand_failed",
                          text: `failed to expand sandbox writable path ${folderGrant.path}: ${(err as Error).message}`,
                          ts: Date.now(),
                        });
                        return "deny";
                      }
                    }
                    // The folder grant itself is the durable approval; do not
                    // also record a one-command escalation rule.
                    return "allow";
                  } catch {
                    return "deny";
                  }
                }
              }
              const synthetic = sandboxEscalationPermissionInput(command, justification, scope);
              const permReq = deps.permissions.buildRequest(reqId, bashTool, synthetic);
              await deps.permissions.enrichForDisplay(permReq, deps.cwd).catch(() => undefined);
              try {
                const resolution = await deps.onPermissionRequest!(permReq);
                const answer = normalizePermissionResolution(resolution);
                if (isAlwaysGrant(answer.decision)) return "always";
                if (answer.decision === "allow") return "allow";
                return "deny";
              } catch {
                return "deny";
              }
            }
          : undefined;
      const verdict = await evaluateSandboxEscalation({
        command: escReq.command,
        denialKind: escReq.denialKind,
        outputEvidence: escReq.outputEvidence,
        ...(escReq.target !== undefined ? { target: escReq.target } : {}),
        ...(escReq.hosts !== undefined ? { hosts: escReq.hosts } : {}),
        ...(escReq.networkWidening !== undefined ? { networkWidening: escReq.networkWidening } : {}),
        cwd: effectiveBashCwd(tc.input, deps.cwd),
        deps: {
          permissions: deps.permissions,
          escalationClassifier: deps.escalationClassifier,
          requestHuman,
          evidence: reviewEvidence?.(),
          signal: effectiveSignal,
        },
      });
      void deps.onEvent?.({
        type: "system_notice",
        id: `esc_${randomUUID()}`,
        kind: "sandbox_escalation_verdict",
        text:
          `sandbox escalation ${verdict.approved ? "approved" : "denied"} ` +
          `(${verdict.source}${verdict.reason ? `: ${verdict.reason}` : ""}) — ${escReq.command.slice(0, 120)}`,
      } as Event);
      return verdict;
    },
    deliveryRoots: deps.deliveryRoots,
    scratchDir: deps.scratchDir,
    projectStateDir: deps.projectStateDir,
    addDeliveryRoot: deps.addDeliveryRoot,
    expandSandboxWritable: deps.expandSandboxWritable,
    activateDiscoveredTools: activatedToolNames
      ? async (names) => {
          const eligible: string[] = [];
          const newly: string[] = [];
          for (const name of new Set(names)) {
            const tool = deps.tools.get(name);
            if (!tool || !isSearchActivatableTool(tool)) continue;
            eligible.push(name);
            if (!activatedToolNames.has(name)) {
              if (deps.activateToolName) {
                if (deps.activateToolName(name)) {
                  newly.push(name);
                  if (activatedToolNames instanceof Set) activatedToolNames.add(name);
                }
              } else if (activatedToolNames instanceof Set) {
                activatedToolNames.add(name);
                newly.push(name);
              }
            }
          }
          if (newly.length > 0 && deps.onEvent) {
            try {
              await deps.onEvent({ type: "tool_activation", names: newly });
            } catch (err) {
              for (const name of newly) {
                if (deps.deactivateToolName) deps.deactivateToolName(name);
                if (activatedToolNames instanceof Set) activatedToolNames.delete(name);
              }
              throw err;
            }
          }
          return eligible;
        }
      : undefined,
    observeFile: deps.fileObservations
      ? (p, s, h, w) => {
          if (deps.forgetCompactedDroppedPath) deps.forgetCompactedDroppedPath(p);
          else if (deps.compactedDroppedPaths instanceof Set) deps.compactedDroppedPaths.delete(p);
          deps.fileObservations!.observe(p, s, h, w);
        }
      : undefined,
    isCompactedDroppedPath: deps.compactedDroppedPaths ? (p) => deps.compactedDroppedPaths!.has(p) : undefined,
    isUnchangedRead: deps.fileObservations ? (p, w, s) => deps.fileObservations!.isUnchangedRead(p, w, s) : undefined,
    checkFileFresh: deps.fileObservations ? (p, s, h, opts) => deps.fileObservations!.checkFresh(p, s, h, opts) : undefined,
    reobserveFile: deps.fileObservations ? (p, s, h) => deps.fileObservations!.reobserveAfterWrite(p, s, h) : undefined,
    // Edit-triggered deeper-subtree instruction injection: candidates are the
    // edited path's ancestor-chain instruction files; the unsurfaced subset is
    // the chain MINUS the startup chain (same walk from cwd — layer-identical
    // dedupe, no path-normalisation guessing) minus everything already injected.
    consumeUnsurfacedSkills: deps.consumeUnsurfacedSkills,
    consumeUnsurfacedInstructions: (() => {
      let startupSources: Promise<Set<string>> | null = null;
      const injected = new Set<string>();
      return async (paths: string[]): Promise<string[]> => {
        if (!deps.startupInstructionSources) return [];
        if (!startupSources) startupSources = deps.startupInstructionSources();
        const startup = await startupSources;
        const fresh: string[] = [];
        for (const p of paths) {
          if (startup.has(p) || injected.has(p)) continue;
          injected.add(p);
          fresh.push(p);
        }
        return fresh;
      };
    })(),
    postWrite: deps.postWrite,
    agentMode: mode,
  };
}

async function gateRepetitionAndReplay(
  doomLoop: DoomLoopDetector,
  tc: ToolUseBlock,
  effectiveInput: unknown,
  deps: AgentDeps,
  emit: (e: Event) => Promise<void>,
  endToolSpan: (err?: Error) => void,
): Promise<{ short?: ToolExecResult | undefined; preWarn: string }> {
  let doomLoopPreWarn = "";
  const dl = doomLoop.check(tc.name, effectiveInput);
  // Telemetry: record which layer fired (if any) with the tool name and the
  // exact-repetition count, so operators can audit false positives and tune
  // thresholds. A zero-context control event — never shown to the model.
  if (dl.kind) {
    await emit({
      type: "doom_loop",
      kind: dl.kind,
      tool: tc.name,
      count: dl.count,
    });
  }
  if (dl.refuse) {
    endToolSpan(new Error(dl.message));
    return {
      short: {
        content: dl.message,
        isError: true,
        error: {
          code: "repetition_refused",
          retryable: false,
          origin: "runtime",
        },
      },
      preWarn: "",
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
      short: {
        content: prefix + cached.content,
        isError: false,
        // Deliberately no artifactRef: the replay text is derived, and letting
        // it flow into artifact stores would persist the dedup banner into
        // supposedly-pristine file bodies (observed as read_artifact poison).
        artifactRef: undefined,
      },
      preWarn: "",
    };
  }
  return { preWarn: doomLoopPreWarn };
}

type ResolvedTool = NonNullable<ReturnType<AgentDeps["tools"]["get"]>>;

/** Start the per-call telemetry span and its end helper. */
function startToolCallSpan(
  deps: AgentDeps,
  tc: ToolUseBlock,
): {
  tracer: ReturnType<typeof getTracer>;
  toolSpan: ToolContext["span"];
  endToolSpan: (err?: Error) => void;
} {
  // Telemetry: one child span per tool call (no-op when disabled).
  const tracer = getTracer();
  const toolSpan = tracer.enabled
    ? tracer.startSpan("codepilot.tool_call", {
        parentSpanId: deps.parentSpan?.spanId,
        attributes: {
          "gen_ai.tool.name": tc.name,
          "gen_ai.tool.call.id": tc.id,
          ...(deps.sessionId ? { "gen_ai.conversation.id": deps.sessionId } : {}),
          "gen_ai.agent.name": deps.isSubagent ? (deps.subagentProfile ?? "subagent") : "codepilot",
          "codepilot.tool_input_size": safeInputSize(tc.input),
        },
      })
    : undefined;
  const endToolSpan = (err?: Error): void => {
    if (!toolSpan) return;
    if (err) tracer.recordError(toolSpan, err);
    tracer.end(toolSpan);
  };
  return { tracer, toolSpan, endToolSpan };
}

/** Execute an admitted, validated tool call and shape its final result. */
async function executeValidatedTool(args: {
  tc: ToolUseBlock;
  deps: AgentDeps;
  tool: ResolvedTool;
  ctx: ToolContext;
  parsed: unknown;
  effectiveInput: unknown;
  doomLoop: DoomLoopDetector | undefined;
  doomLoopPreWarn: string;
  modeSwitchAlways: false | "session" | "project" | "user";
  decidedPolicyVersion: number;
  endToolSpan: (err?: Error) => void;
  timeoutController: AbortController | undefined;
  timeoutMsResolved: number | undefined;
}): Promise<ToolExecResult> {
  const {
    tc,
    deps,
    tool,
    ctx,
    parsed,
    effectiveInput,
    doomLoop,
    doomLoopPreWarn,
    modeSwitchAlways,
    decidedPolicyVersion,
    endToolSpan,
    timeoutController,
    timeoutMsResolved,
  } = args;
  try {
    const execPromise = deps.toolResultReplay
      ? deps.toolResultReplay.execute({ id: tc.id, name: tc.name, input: parsed }, tool)
      : tool.execute(parsed as never, ctx);
    const result = validateToolOutput(
      tool,
      timeoutController
        ? await withToolTimeout(
            tc.name,
            () => execPromise,
            timeoutMsResolved,
            () => timeoutController.abort(),
            effectiveToolInterrupt(tool).graceMs,
          )
        : await execPromise,
    );
    let content = result.content;
    let artifactRef = result.artifactRef;
    ({ content, artifactRef } = await finalizeToolResultText({ hooks: deps.hooks, ctx }, tc, effectiveInput, result, content, artifactRef));
    // Spilled output is unreadable without the retrieval tool; activate it on
    // the next wire rather than carrying its schema on every request.
    if (artifactRef) {
      try {
        await ctx.activateDiscoveredTools?.(["read_artifact"]);
      } catch {
        /* artifact already exists; retrieval remains reachable via discovery */
      }
    }
    if (doomLoop && doomLoopPreWarn) {
      doomLoop.noteWarning(doomLoopPreWarn);
    }
    if (result.isError === true) endToolSpan(new Error(`tool ${tc.name} returned an error`));
    else endToolSpan();
    if (doomLoop && didMutateWorkspace(tc.name, tool.permission, effectiveInput, result.isError === true)) {
      if (ATOMIC_WRITE_TOOLS.has(tc.name)) doomLoop.noteProgress(tc.name, effectiveInput);
      else doomLoop.noteMutation();
    }
    // Cache successful idempotent reads so a later identical call can replay.
    if (doomLoop && result.isError !== true) {
      doomLoop.recordResult(
        tc.name,
        effectiveInput,
        {
          content,
          artifactRef,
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
              text: JSON.stringify({
                ...parsed,
                rememberAuto: true,
                rememberAutoScope: modeSwitchAlways === "project" ? "repo" : modeSwitchAlways === "user" ? "user" : "session",
              }),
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
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      artifactRef,
      blocks,
      images: result.images,
      audio: result.audio,
    };
  } catch (err) {
    endToolSpan(err as Error);
    const isTimeout = err instanceof ToolTimeoutError;
    let content = isTimeout ? (err as Error).message : `tool ${tc.name} threw: ${(err as Error).message}`;
    if (deps.hooks?.hasHooks("PostToolUseFailure")) {
      const fail = await deps.hooks.runPostToolUseFailure(tc.name, effectiveInput, content).catch(() => null);
      if (fail) {
        if (fail.updatedResult !== undefined) content = fail.updatedResult;
        if (fail.feedback) content += `\n\n[hook feedback]\n${fail.feedback}`;
      }
    }
    return {
      content,
      isError: true,
      error: isTimeout ? { code: "timeout", retryable: true, origin: "runtime" } : { code: "tool_crash", retryable: false, origin: "tool" },
    };
  }
}

async function runOneToolImpl(
  tc: ToolUseBlock,
  deps: AgentDeps,
  emit: (e: Event) => Promise<void>,
  mode: AgentMode = "agent",
  doomLoop?: DoomLoopDetector,
  toolSignal?: AbortSignal,
  reviewEvidence?: () => import("@codepilot/permissions/permissionClassifier.js").ReviewEvidence,
  predecidedPermissions?: Map<string, ToolPermissionOutcome>,
): Promise<ToolExecResult> {
  if (signalAborted(deps.signal, toolSignal)) {
    return cancelledBeforeStartResult();
  }
  let effectiveSignal = mergeAbortSignals(deps.signal, toolSignal);
  const { tracer, toolSpan, endToolSpan } = startToolCallSpan(deps, tc);

  const tool = deps.tools.get(tc.name);
  if (tool && effectiveToolInterrupt(tool).behavior === "block") {
    effectiveSignal = toolSignal;
  }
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
      error: {
        code: "permission_denied",
        retryable: false,
        origin: "permission",
      },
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
    const gate = await gateRepetitionAndReplay(doomLoop, tc, effectiveInput, deps, emit, endToolSpan);
    if (gate.short) return gate.short;
    doomLoopPreWarn = gate.preWarn;
  }

  const predecided = predecidedPermissions?.get(tc.id);
  if (predecided) predecidedPermissions?.delete(tc.id);
  const permOutcome = await resolveToolPermission({
    tc,
    deps,
    tool,
    effectiveInput,
    emit,
    endToolSpan,
    tracer,
    toolSpan,
    ...(predecided ? { predecided } : {}),
    reviewEvidence,
  });
  if (permOutcome.kind === "short") return permOutcome.result;
  const { decidedPolicyVersion, modeSwitchAlways } = permOutcome;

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
      const rewritten = await resolveToolPermission({
        tc,
        deps,
        tool,
        effectiveInput,
        emit,
        endToolSpan,
        tracer,
        toolSpan,
        reviewEvidence,
      });
      if (rewritten.kind === "short") return rewritten.result;
    }
  }

  // Validate input via Zod. A validation failure is returned as a tool error
  // so the model can self-correct.
  let parsed: unknown = effectiveInput;
  const safe = tool.inputSchema.safeParse(effectiveInput);
  if (!safe.success) {
    endToolSpan(new Error(`invalid arguments for tool ${tc.name}`));
    return {
      content: invalidInputContent(tc.name, safe.error.issues, effectiveInput),
      isError: true,
      error: { code: "validation_failed", retryable: true, origin: "runtime" },
    };
  }
  parsed = safe.data;

  // Admission is complete; a stop that landed during permission or hooks must
  // not start the tool body.
  if (signalAborted(deps.signal, toolSignal)) {
    endToolSpan(new Error(`tool ${tc.name} cancelled before start`));
    return cancelledBeforeStartResult();
  }

  // Declarative wall-clock budget: the timeout controller's signal merges
  // into the execution context so expiry reaches the tool's own transports
  // through ctx.signal. Input-dependent resolution mirrors hasSideEffects.
  const declaredTimeout = tool.timeoutMs;
  const timeoutMsResolved = typeof declaredTimeout === "function" ? declaredTimeout(parsed as never) : declaredTimeout;
  const timeoutController = timeoutMsResolved ? new AbortController() : undefined;
  const execSignal = timeoutController ? mergeAbortSignals(effectiveSignal, timeoutController.signal) : effectiveSignal;
  const ctx = buildToolContext(deps, tc, mode, execSignal, toolSpan, reviewEvidence);
  // Nested code_mode helpers + tools.call — full permission path, no separate
  // tool_started transcript entries (outer code_mode owns the turn). The
  // caller may pass the executing context/signal (code_mode's cancel tree) so
  // a script timeout aborts nested leaf work too; otherwise inherit this
  // call's execution signal (including any declared tool timeout).
  const leafExecutor = deps.executeLeaf;
  ctx.callDeferredTool = async (name, args, options) => {
    if (!leafExecutor) throw new Error("nested tool execution unavailable: executeLeaf not injected");
    const nestedCtx = options?.ctx ?? ctx;
    const nestedSignal = mergeAbortSignals(execSignal, options?.signal);
    return leafExecutor(name, args, {
      tools: deps.tools,
      mode,
      permissions: deps.permissions,
      hooks: deps.hooks,
      onPermissionRequest: deps.onPermissionRequest,
      ctx: nestedCtx,
      signal: nestedSignal,
    });
  };

  // Mark the call as started: permission is granted, PreToolUse hooks passed,
  // and input validated — execution is now imminent. If the process is killed
  // from here on, crash recovery sees this marker and seals the orphan as
  // "outcome unknown" rather than "never started" (a call killed while still
  // waiting on permission has no marker and is safe to retry).
  await emit({
    type: "tool_started",
    toolCallId: tc.id,
    name: tc.name,
    invocation: invocationForTool(tool),
  });

  return executeValidatedTool({
    tc,
    deps,
    tool,
    ctx,
    parsed,
    effectiveInput,
    doomLoop,
    doomLoopPreWarn,
    modeSwitchAlways,
    decidedPolicyVersion,
    endToolSpan,
    timeoutController,
    timeoutMsResolved,
  });
}

const ATOMIC_WRITE_TOOLS = new Set(["write_file", "edit_file", "apply_patch", "notebook_edit"]);

export function didMutateWorkspace(toolName: string, permission: string, input: unknown, isError: boolean): boolean {
  if (permission === "read") return false;
  if (isError && ATOMIC_WRITE_TOOLS.has(toolName)) return false;
  if (toolName === "bash") {
    const cmd = input && typeof input === "object" ? (input as { command?: unknown | undefined }).command : undefined;
    if (typeof cmd === "string" && isReadOnlyCommand(cmd)) return false;
  }
  return true;
}

export type { HookEngine };
