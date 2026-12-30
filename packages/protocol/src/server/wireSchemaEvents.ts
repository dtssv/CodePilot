/**
 * Runtime Zod schemas for every session event in the wire event stream.
 *
 * `EVENT_SCHEMAS` is keyed by the exact event `type` tag. The union is built
 * from that table, and `wireValidators.KNOWN_EVENT_TAGS` is derived from the
 * same keys, so schema coverage and the tag vocabulary cannot drift.
 */

import { z } from "zod";
import type { Event } from "@codepilot/core";
import {
  AgentModeSchema,
  AudioAttachmentSchema,
  ContentBlockSchema,
  FollowUpItemSchema,
  ImageAttachmentSchema,
  MessageDeltaSchema,
  PermissionModeSchema,
  PlanStepSchema,
  PolicyProvenanceSchema,
  ToolErrorInfoSchema,
  ToolInvocationInfoSchema,
  UsageInfoSchema,
} from "./wireSchemaValues.js";

const eventMetaShape = {
  ts: z.number().optional(),
  parentId: z.string().optional(),
  nodeId: z.string().optional(),
  treeParent: z.string().nullable().optional(),
  cwd: z.string().optional(),
  gitBranch: z.string().optional(),
  version: z.string().optional(),
  schemaVersion: z.number().optional(),
};

function eventObject<T extends z.ZodRawShape>(shape: T) {
  return z.object({ ...eventMetaShape, ...shape }).passthrough();
}

const hookEventNameSchema = z.enum([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "PermissionDenied",
  "PostPermissionDecision",
  "UserPromptSubmit",
  "PreCompact",
  "PostCompact",
  "SessionStart",
  "SessionEnd",
  "Setup",
  "SubagentStart",
  "SubagentStop",
  "FileChanged",
  "CwdChanged",
  "WorktreeCreate",
  "WorktreeRemove",
  "PostToolBatch",
  "ModelSwitch",
  "Notification",
  "PermissionCheck",
  "SystemPromptSection",
  "TurnError",
  "Stop",
]);

const hookExecutionOutcomeSchema = z.enum(["ok", "blocked", "error", "timeout", "untrusted"]);
const hookProvenanceSchema = z
  .object({
    kind: z.enum(["config", "plugin", "runtime"]),
    layer: z.string().optional(),
    name: z.string().optional(),
    path: z.string().optional(),
  })
  .passthrough();

const preflightMatrixStepSchema = z.enum([
  "deny-rules",
  "sensitive-write-floor",
  "workspace-boundary",
  "ask-rules",
  "sandbox-escalation",
  "allow-rules",
  "read-before-write",
  "collaboration-memory-policy",
  "mode-network-sandbox-defaults",
]);

const compactionRungTraceSchema = z
  .object({
    rung: z.enum(["prune", "summarize", "hard-trim", "budget-reset"]),
    fired: z.boolean(),
    reason: z.string(),
    tokensBefore: z.number(),
    tokensAfter: z.number(),
  })
  .passthrough();

const compactionSummaryFailureSchema = z
  .object({
    cause: z.enum(["error", "degenerate"]),
    detail: z.string(),
    outcome: z.enum(["aborted", "hard-trim-fallback"]),
  })
  .passthrough();

const compactionActiveWorkSchema = z
  .object({
    backgroundJobs: z
      .array(
        z
          .object({
            id: z.string(),
            command: z.string(),
            ownerSessionId: z.string().optional(),
            startedAt: z.string().optional(),
            status: z.literal("running"),
          })
          .passthrough(),
      )
      .optional(),
    subagents: z
      .array(
        z
          .object({
            sessionId: z.string(),
            objective: z.string(),
            parentToolCallId: z.string().optional(),
            runSeq: z.number().optional(),
            startedAt: z.number().optional(),
            status: z.literal("running"),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

const inputFitSchema = z
  .object({
    contextWindow: z.number(),
    inputTokensEstimate: z.number(),
    safetyMarginTokens: z.number(),
    availableOutputTokens: z.number(),
    requestedMaxTokens: z.number().optional(),
    effectiveMaxTokens: z.number(),
    maxTokensFittedToInput: z.boolean(),
    reasons: z.array(z.string()),
  })
  .passthrough();

const toolErrorSchema = ToolErrorInfoSchema;
const toolInvocationSchema = ToolInvocationInfoSchema;

let EventSchema: z.ZodType<Event>;

export const EVENT_SCHEMAS = {
  activity: eventObject({
    type: z.literal("activity"),
    phase: z.enum(["model", "tools"]),
    since: z.number(),
    tools: z.array(z.string()).optional(),
  }),
  attempt: eventObject({
    type: z.literal("attempt"),
    turn: z.number(),
    attemptIndex: z.number(),
    outcome: z.enum(["retry", "sealed", "aborted", "error"]),
    failureKind: z.enum(["payload_too_large", "media_limit", "context_overflow", "invalid_reasoning", "content_policy", "transient", "fatal"]).optional(),
    finishReason: z.string().optional(),
    sealedToolCalls: z.number().optional(),
    shrinkStep: z.enum(["payload", "overflow", "media"]).optional(),
    usage: z.object({ input: z.number(), output: z.number(), cacheRead: z.number().optional(), cacheWrite: z.number().optional() }).passthrough().optional(),
    ts: z.number(),
  }),
  bash_output: eventObject({
    type: z.literal("bash_output"),
    toolCallId: z.string(),
    tail: z.string(),
    truncated: z.boolean(),
  }),
  branch: eventObject({
    type: z.literal("branch"),
    fromNodeId: z.string().optional(),
    toNodeId: z.string(),
  }),
  branch_summary: eventObject({
    type: z.literal("branch_summary"),
    summary: z.string(),
    fromNodeId: z.string(),
    readFiles: z.array(z.string()).optional(),
    modifiedFiles: z.array(z.string()).optional(),
  }),
  browser_direct: eventObject({
    type: z.literal("browser_direct"),
    id: z.string().optional(),
    command: z.string(),
    output: z.string(),
    ok: z.boolean(),
  }),
  budget_exceeded: eventObject({
    type: z.literal("budget_exceeded"),
    which: z.enum(["cost", "tokens"]),
    limit: z.number(),
    observed: z.number(),
    usage: z.object({ input: z.number(), output: z.number(), costUSD: z.number().optional() }).passthrough(),
  }),
  compaction: eventObject({
    type: z.literal("compaction"),
    summary: z.string(),
    kind: z.enum(["summary", "micro-fold"]).optional(),
    generation: z.number().optional(),
    keepFrom: z.number().optional(),
    level: z.enum(["verbatim", "fold", "summarize", "hard-trim"]).optional(),
    folds: z
      .array(
        z
          .object({
            toolCallId: z.string(),
            content: z.string(),
            originalChars: z.number(),
            name: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
    stripReasoningMessageIds: z.array(z.string()).optional(),
    rungs: z.array(compactionRungTraceSchema).optional(),
    summaryFailure: compactionSummaryFailureSchema.optional(),
    activeWork: compactionActiveWorkSchema.optional(),
  }),
  compaction_diagnostic: eventObject({
    type: z.literal("compaction_diagnostic"),
    trigger: z.enum(["auto", "manual", "precompute", "mid-turn", "usage-pressure", "overflow", "payload", "native"]),
    phase: z.enum(["prune", "summarize", "hard-trim", "budget-reset", "adoption", "unknown"]),
    implementation: z.enum(["local-summary", "local-prune", "local-reset", "provider-native"]),
    reason: z.string(),
    tokensBefore: z.number().optional(),
    tokensAfter: z.number().optional(),
    cachePreserved: z.boolean().optional(),
    fallbackLevel: z.enum(["verbatim", "fold", "summarize", "hard-trim"]).optional(),
    summaryFailure: compactionSummaryFailureSchema.optional(),
    rungs: z.array(compactionRungTraceSchema).optional(),
    background: z.boolean().optional(),
    state: z.enum(["started", "staged", "discarded", "failed", "native"]).optional(),
    durationMs: z.number().nonnegative().optional(),
    usage: UsageInfoSchema.optional(),
    model: z.string().optional(),
  }),
  content_replacement: eventObject({
    type: z.literal("content_replacement"),
    ownerId: z.string(),
    target: z.enum(["tool_result", "image", "tool_call_input"]),
    artifactRef: z.string(),
    bytes: z.number(),
    tool: z.string().optional(),
  }),
  context_edit: eventObject({
    type: z.literal("context_edit"),
    target: z.string(),
    replacement: z.string().nullable(),
    reason: z.string().optional(),
  }),
  context_injection: eventObject({
    type: z.literal("context_injection"),
    channel: z.string(),
    hash: z.string(),
    text: z.string(),
  }),
  degeneration: eventObject({
    type: z.literal("degeneration"),
    action: z.literal("stopped"),
    unit: z.string(),
    repeats: z.number(),
    soFarLen: z.number(),
  }),
  doom_loop: eventObject({
    type: z.literal("doom_loop"),
    kind: z.enum(["warn", "refuse", "seq", "path", "ask_reask"]),
    tool: z.string(),
    count: z.number(),
  }),
  edit_delta: eventObject({
    type: z.literal("edit_delta"),
    path: z.string(),
    index: z.number(),
    total: z.number(),
    strategy: z.string(),
    occurrences: z.number(),
  }),
  error: eventObject({
    type: z.literal("error"),
    message: z.string(),
    recoverable: z.boolean(),
    recoveryHint: z.string().optional(),
  }),
  extension_audit: eventObject({
    type: z.literal("extension_audit"),
    extension: z.enum(["plugin", "mcp"]),
    kind: z.enum(["schema_validation", "trust_decision", "capability_denied", "registration", "failure_containment", "lifecycle"]),
    subject: z.string(),
    outcome: z.enum(["ok", "rejected", "denied", "error", "degraded", "contained"]),
    detail: z.string().optional(),
  }),
  file_ledger: eventObject({
    type: z.literal("file_ledger"),
    read: z.array(z.string()),
    modified: z.array(z.string()),
  }),
  followup: eventObject({
    type: z.literal("followup"),
    action: z.enum(["queued", "removed", "cleared", "started", "updated"]),
    items: z.array(FollowUpItemSchema),
  }),
  goal_progress: eventObject({
    type: z.literal("goal_progress"),
    goalId: z.string().optional(),
    objective: z.string().optional(),
    round: z.number(),
    status: z.enum(["running", "completed", "blocked", "round_limit"]),
    maxRounds: z.number().optional(),
    maxStalls: z.number().optional(),
    stalls: z.number().optional(),
    progress: z.boolean().optional(),
    reason: z.string().optional(),
    blockedReason: z.string().optional(),
  }),
  goal_request: eventObject({
    type: z.literal("goal_request"),
    goalId: z.string().optional(),
    objective: z.string(),
    maxRounds: z.number().optional(),
    reason: z.string().optional(),
  }),
  goal_status: eventObject({
    type: z.literal("goal_status"),
    goalId: z.string().optional(),
    status: z.enum(["completed", "blocked"]),
    reason: z.string().optional(),
  }),
  hook_execution: eventObject({
    type: z.literal("hook_execution"),
    hookEvent: hookEventNameSchema,
    handlerType: z.enum(["command", "http", "mcp_tool", "prompt", "agent", "unknown"]),
    outcome: hookExecutionOutcomeSchema,
    durationMs: z.number(),
    exitCode: z.number().nullable().optional(),
    subjectHash: z.string().optional(),
    provenance: hookProvenanceSchema.optional(),
    tool: z.string().optional(),
  }),
  hook_rewrite: eventObject({
    type: z.literal("hook_rewrite"),
    hookEvent: hookEventNameSchema,
    tool: z.string().optional(),
    hook: z.string(),
    provenance: hookProvenanceSchema.optional(),
    target: z.enum(["input", "result"]),
    before: z.string(),
    after: z.string(),
    truncated: z.boolean().optional(),
  }),
  interrupted_run: eventObject({
    type: z.literal("interrupted_run"),
    sessionId: z.string(),
    claim: z
      .object({
        executionId: z.string(),
        turn: z.number(),
        model: z.string(),
        startedAt: z.number(),
        lastSeq: z.number().optional(),
        phase: z.enum(["sampling", "tools"]).optional(),
        fingerprint: z.string().optional(),
      })
      .passthrough()
      .optional(),
    sealedToolCalls: z.number(),
    sealedTools: z
      .array(z.object({ toolCallId: z.string(), name: z.string(), error: toolErrorSchema, invocation: toolInvocationSchema.optional() }).passthrough())
      .optional(),
    sealedNestedInvocations: z
      .array(
        z
          .object({
            invocationId: z.string(),
            parentToolCallId: z.string().optional(),
            subagentSessionId: z.string().optional(),
            subagentParentSessionId: z.string().optional(),
            subagentParentToolCallId: z.string().optional(),
            name: z.string(),
            error: toolErrorSchema,
            invocation: toolInvocationSchema.optional(),
          })
          .passthrough(),
      )
      .optional(),
    restartLimited: z.boolean().optional(),
  }),
  label: eventObject({
    type: z.literal("label"),
    targetNodeId: z.string(),
    label: z.string().optional(),
  }),
  log_gap: eventObject({
    type: z.literal("log_gap"),
    corruptLines: z.number(),
  }),
  message: eventObject({
    type: z.literal("message"),
    id: z.string(),
    role: z.enum(["user", "assistant"]),
    content: z.array(ContentBlockSchema),
    pinned: z.boolean().optional(),
    images: z.array(ImageAttachmentSchema).optional(),
    files: z.array(z.object({ name: z.string(), path: z.string(), mediaType: z.string().optional(), bytes: z.number() }).passthrough()).optional(),
    model: z.string().optional(),
    provider: z.string().optional(),
    endpoint: z.string().optional(),
    turnStart: z.boolean().optional(),
    steer: z.boolean().optional(),
    displayAs: z.string().optional(),
    inboxItemId: z.string().optional(),
  }),
  message_delta: eventObject({
    type: z.literal("message_delta"),
    messageId: z.string(),
    delta: MessageDeltaSchema,
  }),
  mode: eventObject({
    type: z.literal("mode"),
    mode: AgentModeSchema,
  }),
  mode_request: eventObject({
    type: z.literal("mode_request"),
    mode: AgentModeSchema,
    reason: z.string().optional(),
    rememberAuto: z.boolean().optional(),
    rememberAutoScope: z.enum(["session", "repo", "user"]).optional(),
  }),
  model: eventObject({
    type: z.literal("model"),
    model: z.string(),
    providerId: z.string().optional(),
  }),
  native_compaction: eventObject({
    type: z.literal("native_compaction"),
    action: z.enum(["adopt", "clear"]),
    items: z.array(z.unknown()).optional(),
    coversMessages: z.number().int().positive().optional(),
    identityHash: z.string(),
    model: z.string().optional(),
    provider: z.string().optional(),
  }),
  net_proxy: eventObject({
    type: z.literal("net_proxy"),
    kind: z.enum(["refusal", "tunnel", "secret_failure"]),
    host: z.string(),
    port: z.number().optional(),
    header: z.string().optional(),
    source: z.enum(["env", "command"]).optional(),
    attempts: z.number().optional(),
    failures: z.number().optional(),
  }),
  permission_decision: eventObject({
    type: z.literal("permission_decision"),
    invocationId: z.string(),
    requestId: z.string().optional(),
    toolCallId: z.string().optional(),
    parentToolCallId: z.string().optional(),
    tool: z.string(),
    decision: z.enum(["allow", "deny"]),
    source: z.enum(["policy", "rule", "user", "classifier", "mode", "headless", "handler-error", "hook", "abort"]),
    scope: z.enum(["once", "session", "project", "user", "auto", "rule", "policy"]),
    reason: z.string().optional(),
    cause: PolicyProvenanceSchema.optional(),
    matrixStep: preflightMatrixStepSchema.optional(),
    policyVersion: z.number(),
    inputHash: z.string().optional(),
    grantedRules: z.array(z.string()).optional(),
    classifier: z
      .object({
        verdict: z.enum(["allow", "deny", "uncertain"]),
        confidence: z.number().optional(),
        demotedFrom: z.enum(["allow", "deny"]).optional(),
        evidenceCited: z.string().optional(),
        evidenceTokens: z.number().optional(),
      })
      .passthrough()
      .optional(),
  }),
  permission_mode: eventObject({
    type: z.literal("permission_mode"),
    mode: PermissionModeSchema,
  }),
  pin: eventObject({
    type: z.literal("pin"),
    messageId: z.string(),
    pinned: z.boolean(),
  }),
  plan: eventObject({
    type: z.literal("plan"),
    steps: z.array(PlanStepSchema),
  }),
  plugin_ui: eventObject({
    type: z.literal("plugin_ui"),
    plugin: z.string(),
    panelId: z.string(),
    op: z.enum(["render", "update", "unrender"]),
    frame: z.record(z.string(), z.unknown()).optional(),
  }),
  policy_verdict: eventObject({
    type: z.literal("policy_verdict"),
    turn: z.number(),
    policy: z.string(),
    verdict: z.enum(["notice", "lockTools", "wrapUp"]),
  }),
  provider_capability_degraded: eventObject({
    type: z.literal("provider_capability_degraded"),
    capability: z.string(),
    detail: z.string(),
    model: z.string().optional(),
  }),
  provider_failover: eventObject({
    type: z.literal("provider_failover"),
    from: z.string(),
    to: z.string(),
    reason: z.string(),
    failureKind: z.string(),
    model: z.string().optional(),
    requestedModel: z.string().optional(),
    actualModel: z.string().optional(),
  }),
  request: eventObject({
    type: z.literal("request"),
    startedAt: z.number(),
    finishedAt: z.number(),
    durationMs: z.number(),
    ttftMs: z.number().optional(),
    model: z.string().optional(),
    provider: z.string().optional(),
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    cacheReadTokens: z.number().optional(),
    cacheWriteTokens: z.number().optional(),
    cacheBreakpoints: z.number().optional(),
    ok: z.boolean(),
    systemNoticeIds: z.array(z.string()).optional(),
    failureKind: z.enum(["payload_too_large", "media_limit", "context_overflow", "invalid_reasoning", "content_policy", "transient", "fatal"]).optional(),
    inputFingerprint: z.string().optional(),
    traceId: z.string().optional(),
    spanId: z.string().optional(),
  }),
  request_input: eventObject({
    type: z.literal("request_input"),
    inputFingerprint: z.string(),
    wireMessagesHash: z.string(),
    baseMessagesHash: z.string(),
    systemPromptHash: z.string().optional(),
    toolsHash: z.string().optional(),
    controlsHash: z.string(),
    nativePrefixHash: z.string().optional(),
    systemPromptArtifactRef: z.string().optional(),
    toolsArtifactRef: z.string().optional(),
    controlsArtifactRef: z.string().optional(),
    messagesArtifactRef: z.string().optional(),
    generatedSuffixArtifactRef: z.string().optional(),
    nativePrefixArtifactRef: z.string().optional(),
    providerConfigArtifactRef: z.string().optional(),
    promptCompositionArtifactRef: z.string().optional(),
    contextTransform: z.enum(["absent", "unchanged", "rewritten"]),
    transcriptProjection: z.enum(["live", "full-history-fork-raw"]).optional(),
    runtimeContext: z.enum(["absent", "generated"]),
    trailingUser: z.enum(["absent", "generated"]),
    nativePrefixState: z.enum(["absent", "adopted-opaque"]),
    providerOnlyTrailingCount: z.number(),
    messageCount: z.number(),
    toolCount: z.number(),
    systemPromptBlockCount: z.number(),
    inputFit: inputFitSchema.optional(),
    outputBudget: z
      .object({
        provider: z.enum(["anthropic", "gemini"]),
        requestedMaxTokens: z.number().optional(),
        hardMaxOutputTokens: z.number().optional(),
        requestedThinkingBudget: z.number(),
        effectiveMaxTokens: z.number().optional(),
        effectiveThinkingBudget: z.number(),
        thinkingEnabled: z.boolean(),
        answerHeadroom: z.number(),
        maxTokensClampedToHardCap: z.boolean(),
        thinkingBudgetClamped: z.boolean(),
        thinkingDisabledForAnswerRoom: z.boolean(),
        reasons: z.array(z.string()),
      })
      .passthrough()
      .optional(),
  }),
  retry: eventObject({
    type: z.literal("retry"),
    attempt: z.number(),
    maxAttempts: z.number(),
    delayMs: z.number(),
    reason: z.string(),
    discardMessageId: z.string().optional(),
    discardToolCallIds: z.array(z.string()).optional(),
  }),
  rewind: eventObject({
    type: z.literal("rewind"),
    toMessageId: z.string(),
    files: z.boolean().optional(),
    undoTrail: z
      .array(
        z
          .object({
            action: z.enum(["push", "undo", "redo"]),
            baselineId: z.string(),
            afterId: z.string(),
            label: z.string(),
            baseTree: z.string().optional(),
            afterTree: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
  }),
  status: eventObject({
    type: z.literal("status"),
    status: z.enum(["idle", "running", "waiting_permission", "compacting"]),
    claim: z
      .object({
        executionId: z.string(),
        turn: z.number(),
        model: z.string(),
        fingerprint: z.string(),
        startedAt: z.number(),
        lastSeq: z.number().optional(),
        phase: z.enum(["sampling", "tools"]).optional(),
      })
      .passthrough()
      .optional(),
  }),
  stop_continue: eventObject({
    type: z.literal("stop_continue"),
    count: z.number(),
    cap: z.number(),
    reason: z.string(),
  }),
  subagent: eventObject({
    type: z.literal("subagent"),
    parentToolCallId: z.string(),
    index: z.number(),
    objective: z.string(),
    state: z.enum(["running", "ok", "failed", "interrupted"]).optional(),
    event: z.lazy(() => EventSchema).optional(),
    sessionId: z.string().optional(),
    runSeq: z.number().optional(),
    background: z.boolean().optional(),
    summary: z.string().optional(),
    steps: z.number().optional(),
    usage: UsageInfoSchema.optional(),
    agentType: z.string().optional(),
    model: z.string().optional(),
    teamRole: z.string().optional(),
    teamMember: z.string().optional(),
  }),
  system_notice: eventObject({
    type: z.literal("system_notice"),
    id: z.string(),
    kind: z.string(),
    text: z.string(),
    subagentSessionId: z.string().optional(),
    subagentRunSeq: z.number().optional(),
    subagentStatus: z.enum(["running", "ok", "failed", "interrupted"]).optional(),
    mediaKind: z.enum(["image", "video"]).optional(),
    mediaPaths: z.array(z.string()).optional(),
    mediaWidth: z.number().optional(),
    mediaHeight: z.number().optional(),
  }),
  team_message: eventObject({
    type: z.literal("team_message"),
    from: z.string(),
    to: z.string(),
    content: z.string(),
    timestamp: z.number(),
    kind: z.enum(["assignment", "conclusion", "conflict", "summary", "status"]).optional(),
    sessionId: z.string().optional(),
  }),
  token_budget_reset: eventObject({
    type: z.literal("token_budget_reset"),
    trigger: z.enum(["auto", "manual", "precompute", "mid-turn", "usage-pressure", "overflow", "payload", "native"]),
    reason: z.string(),
    message: z.string(),
    tokensBefore: z.number(),
    tokensAfter: z.number(),
    level: z.literal("hard-trim"),
    rungs: z.array(compactionRungTraceSchema),
  }),
  tool_activation: eventObject({
    type: z.literal("tool_activation"),
    names: z.array(z.string()),
  }),
  tool_call: eventObject({
    type: z.literal("tool_call"),
    id: z.string(),
    name: z.string(),
    input: z.unknown(),
    invocation: toolInvocationSchema.optional(),
  }),
  tool_invocation: eventObject({
    type: z.literal("tool_invocation"),
    invocationId: z.string(),
    parentToolCallId: z.string().optional(),
    subagentSessionId: z.string().optional(),
    subagentParentSessionId: z.string().optional(),
    subagentParentToolCallId: z.string().optional(),
    name: z.string(),
    phase: z.enum(["started", "finished"]),
    invocation: toolInvocationSchema.optional(),
    ok: z.boolean().optional(),
    error: toolErrorSchema.optional(),
    durationMs: z.number().optional(),
  }),
  tool_result: eventObject({
    type: z.literal("tool_result"),
    toolCallId: z.string(),
    name: z.string(),
    content: z.string(),
    isError: z.boolean().optional(),
    error: toolErrorSchema.optional(),
    structuredContent: z.unknown().optional(),
    artifactRef: z.string().optional(),
    invocation: toolInvocationSchema.optional(),
    images: z.array(ImageAttachmentSchema).optional(),
    audio: z.array(AudioAttachmentSchema).optional(),
  }),
  tool_started: eventObject({
    type: z.literal("tool_started"),
    toolCallId: z.string(),
    name: z.string(),
    invocation: toolInvocationSchema.optional(),
  }),
  tool_surface: eventObject({
    type: z.literal("tool_surface"),
    names: z.array(z.string()),
  }),
  turn_budget: eventObject({
    type: z.literal("turn_budget"),
    turn: z.number(),
    windDownAt: z.number().nullable(),
    maxTurns: z.number().nullable(),
    stalledTurns: z.number(),
    warning: z.boolean().optional(),
  }),
  undo_boundary: eventObject({
    type: z.literal("undo_boundary"),
    action: z.enum(["push", "undo", "redo"]),
    baselineId: z.string(),
    afterId: z.string(),
    label: z.string(),
    baseTree: z.string().optional(),
    afterTree: z.string().optional(),
  }),
  usage: eventObject({
    type: z.literal("usage"),
    usage: UsageInfoSchema,
    rollup: z.boolean().optional(),
    model: z.string().optional(),
    attribution: z
      .object({
        kind: z.literal("subagent"),
        parentToolCallId: z.string().optional(),
        subagentSessionId: z.string().optional(),
        agentType: z.string().optional(),
        model: z.string().optional(),
        teamRole: z.string().optional(),
        teamMember: z.string().optional(),
      })
      .passthrough()
      .optional(),
    auxiliary: z.enum(["compaction", "title", "branch-summary"]).optional(),
  }),
  user_bash: eventObject({
    type: z.literal("user_bash"),
    id: z.string().optional(),
    command: z.string(),
    output: z.string(),
    exitCode: z.number().nullable(),
    cancelled: z.boolean(),
    truncated: z.boolean(),
    excludeFromContext: z.boolean().optional(),
  }),
  user_bash_output: eventObject({
    type: z.literal("user_bash_output"),
    id: z.string(),
    command: z.string(),
    delta: z.string(),
  }),
  workspace_files: eventObject({
    type: z.literal("workspace_files"),
    files: z.array(
      z
        .object({
          path: z.string(),
          status: z.enum(["added", "modified", "deleted"]),
          added: z.number(),
          removed: z.number(),
        })
        .passthrough(),
    ),
  }),
} as const;

export type EventTag = keyof typeof EVENT_SCHEMAS;

/** Exhaustive tag set derived from the schema table. */
export const EVENT_SCHEMA_TAGS = Object.keys(EVENT_SCHEMAS) as EventTag[];

EventSchema = z.discriminatedUnion("type", Object.values(EVENT_SCHEMAS) as never) as unknown as z.ZodType<Event>;

export { EventSchema };
