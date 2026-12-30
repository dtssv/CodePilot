/**
 * Shared wire value schemas: enums, core payload shapes, and domain value
 * objects composed by request/result schemas and by the event registry.
 *
 * These schemas are the runtime single source of truth for the structures that
 * cross the wire more than once. Objects use passthrough so additive server
 * fields remain forward-compatible; validation checks the declared shape and
 * callers keep the original payload rather than a stripped copy.
 */

import type { ToolErrorInfo, ToolInvocationInfo } from "@codepilot/contracts/blocks.js";
import type { PolicyProvenance } from "@codepilot/contracts/permissions.js";
import type {
  AgentMode,
  BranchNodeSummary,
  BudgetReport,
  CacheWasteReport,
  ConnectorListPage,
  Diagnostic,
  EngineUpdateInfo,
  InspectMcpServerResult,
  InstalledMcpServer,
  InstallMcpJsonResult,
  InstallSkillArchiveResult,
  MarketplaceEntry,
  McpMarketLink,
  McpSummary,
  PermissionDecision,
  PermissionMode,
  PluginCapabilityReport,
  ProjectMcpServer,
  ProviderPreset,
  ReasoningEffort,
  RichSessionSummary,
  SaveSkillResult,
  ScheduledTask,
  SessionContextReport,
  SessionUsageSummary,
  SkillContent,
  SkillFileContent,
  SkillListPage,
  ToolInvocationLedgerEntry,
  UsageInfo,
} from "@codepilot/core";
import { ProviderPresetSchema as CoreProviderPresetSchema } from "@codepilot/providers/schemaModels.js";
import { z } from "zod";

export const AgentModeSchema = z.enum(["chat", "plan", "agent"]) satisfies z.ZodType<AgentMode>;
export const PermissionModeSchema = z.enum(["ask", "auto-edit", "yolo", "auto", "dont-ask"]) satisfies z.ZodType<PermissionMode>;
export const ReasoningEffortSchema = z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]) satisfies z.ZodType<ReasoningEffort>;
export const PermissionDecisionSchema = z.enum(["allow", "deny", "always", "always-project", "always-user"]) satisfies z.ZodType<PermissionDecision>;
export const CopilotAuthStateSchema = z.enum(["idle", "pending", "authorized", "error"]);
export const CompletionKindSchema = z.enum(["file", "dir", "mcp", "git", "skill"]);
export const CommandSourceSchema = z.enum(["builtin", "project", "user", "plugin", "mcp"]);
export const CommandKindSchema = z.enum(["local", "prompt"]);
export const PermissionRuleScopeSchema = z.enum(["repo", "user", "session"]);
export const PermissionRuleEffectSchema = z.enum(["allow", "ask", "deny"]);
export const WorkspaceEntryKindSchema = z.enum(["file", "directory"]);
export const WorkspaceEncodingSchema = z.enum(["utf8", "base64"]);
export const PromptDeliverySchema = z.enum(["auto", "queue", "steer", "interrupt"]);
export const PromptSendDeliveryResultSchema = z.enum(["started", "queued", "steered", "rejected"]);
export const PromptResumeDeliveryResultSchema = z.enum(["started", "queued", "noop"]);
export const ServerChannelSchema = z.literal("engine");
export const ProviderPresetZodSchema = CoreProviderPresetSchema as z.ZodType<ProviderPreset>;

export const PolicyProvenanceSchema: z.ZodType<PolicyProvenance> = z
  .object({
    kind: z.enum([
      "deny-rule",
      "ask-rule",
      "allow-rule",
      "fallback-allow",
      "read-before-write",
      "sensitive-floor",
      "workspace-boundary",
      "sandbox-expand",
      "escalation",
      "mode",
      "tool-policy",
      "tool-semantic",
      "network",
      "sandbox-confined",
      "read-only",
      "default",
    ]),
    detail: z.string().optional(),
    subject: z.string().optional(),
    ruleScope: z.enum(["policy", "user", "project", "session"]).optional(),
  })
  .passthrough() as unknown as z.ZodType<PolicyProvenance>;

const nonEmptyString = z.string().min(1);
const stringRecord = z.record(z.string(), z.string());
const numberRecord = z.record(z.string(), z.number());
const optionalString = z.string().optional();
const unknownRecord = z.record(z.string(), z.unknown());

// ---- Content blocks and usage -------------------------------------------------

export const UsageInfoSchema: z.ZodType<UsageInfo> = z
  .object({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number().optional(),
    cacheWrite: z.number().optional(),
    promptTokens: z.number().optional(),
    costUSD: z.number().optional(),
    cacheBreakpoints: z.number().optional(),
  })
  .passthrough() as unknown as z.ZodType<UsageInfo>;

export const zUsageInfo = UsageInfoSchema;

export const ToolInvocationInfoSchema: z.ZodType<ToolInvocationInfo> = z
  .object({
    source: z.enum(["builtin", "mcp", "plugin"]),
    mcpServer: optionalString,
    mcpToolName: optionalString,
    pluginName: optionalString,
  })
  .passthrough() as unknown as z.ZodType<ToolInvocationInfo>;

export const ToolErrorInfoSchema: z.ZodType<ToolErrorInfo> = z
  .object({
    code: z.enum([
      "unknown_tool",
      "permission_denied",
      "hook_blocked",
      "validation_failed",
      "sandbox_denied",
      "timeout",
      "cancelled",
      "interrupted",
      "superseded",
      "outcome_unknown",
      "tool_crash",
      "output_overflow",
      "repetition_refused",
    ]),
    retryable: z.boolean(),
    origin: z.enum(["permission", "sandbox", "hook", "tool", "runtime", "user"]),
  })
  .passthrough() as unknown as z.ZodType<ToolErrorInfo>;

export const ContentBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }).passthrough(),
  z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.unknown() }).passthrough(),
  z
    .object({
      type: z.literal("tool_result"),
      toolCallId: z.string(),
      content: z.string(),
      isError: z.boolean().optional(),
      error: ToolErrorInfoSchema.optional(),
      artifactRef: optionalString,
      name: optionalString,
    })
    .passthrough(),
  z
    .object({
      type: z.literal("reasoning"),
      text: z.string(),
      signature: optionalString,
      id: optionalString,
    })
    .passthrough(),
]);

export const MessageDeltaSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }).passthrough(),
  z.object({ type: z.literal("reasoning"), text: z.string() }).passthrough(),
  z.object({ type: z.literal("tool_input_json"), toolCallId: z.string(), partialJson: z.string(), toolName: optionalString }).passthrough(),
]);

export const PlanStepSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    status: z.enum(["pending", "in_progress", "completed"]),
  })
  .passthrough();

export const ImageAttachmentSchema = z
  .object({
    mediaType: z.string(),
    base64: z.string(),
    mediaId: optionalString,
    fileName: optionalString,
    displayOnly: z.boolean().optional(),
  })
  .passthrough();

export const AudioAttachmentSchema = z.object({ mediaType: z.string(), base64: z.string() }).passthrough();

export const SavedUploadSchema = z
  .object({
    name: z.string(),
    path: z.string(),
    mediaType: optionalString,
    bytes: z.number(),
  })
  .passthrough();

export const PromptFileSchema = z
  .object({
    name: z.string(),
    mediaType: optionalString,
    base64: z.string(),
  })
  .passthrough();

export const FollowUpItemSchema = z
  .object({
    id: z.string(),
    text: z.string(),
    images: z.array(ImageAttachmentSchema).optional(),
    files: z.array(PromptFileSchema).optional(),
    savedFiles: z.array(SavedUploadSchema).optional(),
    prepared: z.literal(true).optional(),
    preparing: z.literal(true).optional(),
    preparedText: optionalString,
    preparedImages: z.array(ImageAttachmentSchema).optional(),
    preparationFailed: z.literal(true).optional(),
    seq: z.number().optional(),
    queuedAt: z.number(),
  })
  .passthrough();

export const QuestionSpecsSchema: z.ZodType<import("@codepilot/core").QuestionRequest["questions"]> = z.array(
  z
    .object({
      id: z.string(),
      header: optionalString,
      question: z.string(),
      warning: optionalString,
      options: z.array(z.object({ label: z.string(), description: optionalString }).passthrough()).optional(),
      multiSelect: z.boolean().optional(),
    })
    .passthrough(),
) as unknown as z.ZodType<import("@codepilot/core").QuestionRequest["questions"]>;

export const zQuestionSpecs = QuestionSpecsSchema;

// ---- Diagnostics, updates, summaries, ledger ---------------------------------

export const DiagnosticSchema: z.ZodType<Diagnostic> = z
  .object({
    line: z.number().int(),
    column: z.number().int().optional(),
    endLine: z.number().int().optional(),
    endColumn: z.number().int().optional(),
    severity: z.enum(["error", "warning", "info", "hint"]),
    message: z.string(),
    source: optionalString,
    code: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough() as unknown as z.ZodType<Diagnostic>;

export const zDiagnostic = DiagnosticSchema;

export const EngineUpdateInfoSchema: z.ZodType<EngineUpdateInfo> = z
  .object({
    channel: z.literal("engine"),
    current: z.string(),
    latest: z.string().nullable(),
    available: z.boolean(),
    tag: optionalString,
    installRoot: z.string().nullable(),
    canAutoApply: z.boolean(),
  })
  .passthrough() as unknown as z.ZodType<EngineUpdateInfo>;

export const zEngineUpdateInfo = EngineUpdateInfoSchema;

export const RichSessionSummarySchema: z.ZodType<RichSessionSummary> = z
  .object({
    id: z.string(),
    title: z.string(),
    updatedAt: z.number(),
    cwd: z.string(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    mode: AgentModeSchema.optional(),
    model: optionalString,
    messageCount: z.number().int(),
    forkedFromId: optionalString,
    liveWriterPid: z.number().int().optional(),
    running: z.boolean().optional(),
  })
  .passthrough() as unknown as z.ZodType<RichSessionSummary>;

export const zRichSessionSummary = RichSessionSummarySchema;

export const ToolInvocationInfoValueSchema = ToolInvocationInfoSchema;

export const ToolInvocationLedgerEntrySchema: z.ZodType<ToolInvocationLedgerEntry> = z
  .object({
    invocationId: z.string(),
    parentToolCallId: optionalString,
    name: z.string(),
    invocation: ToolInvocationInfoSchema.optional(),
    subagentSessionId: optionalString,
    subagentParentSessionId: optionalString,
    subagentParentToolCallId: optionalString,
    startedAt: z.number().optional(),
    finishedAt: z.number().optional(),
    durationMs: z.number().optional(),
    outcome: z.enum(["ok", "error", "rejected", "interrupted", "unknown_outcome", "incomplete"]),
    error: ToolErrorInfoSchema.optional(),
    permission: unknownRecord.optional(),
    recordKind: z.enum(["canonical", "legacy"]),
  })
  .passthrough() as unknown as z.ZodType<ToolInvocationLedgerEntry>;

export const zToolInvocationLedgerEntry = ToolInvocationLedgerEntrySchema;

export const BranchNodeSummarySchema: z.ZodType<BranchNodeSummary> = z
  .object({
    id: z.string(),
    parentId: optionalString,
    index: z.number().int(),
    category: z.string(),
    text: z.string(),
    searchText: z.string(),
    userLabel: optionalString,
  })
  .passthrough() as unknown as z.ZodType<BranchNodeSummary>;

export const CacheMissSchema = z
  .object({
    turnIndex: z.number().int(),
    cause: z.string(),
    missedTokens: z.number(),
    missedCostUSD: z.number().optional(),
    idleMs: z.number(),
    breakOffset: z.number().int().optional(),
    breakRegion: z.enum(["tools", "system", "history"]).optional(),
    breakDiffArtifact: optionalString,
  })
  .passthrough();

export const CacheWasteReportSchema: z.ZodType<CacheWasteReport> = z
  .object({
    misses: z.array(CacheMissSchema),
    wastedTokens: z.number(),
    wastedCostUSD: z.number(),
    expectedRebills: z.number().int(),
    hitRate: z.number().optional(),
    totalCacheReadTokens: z.number(),
    totalInputTokens: z.number(),
  })
  .passthrough() as unknown as z.ZodType<CacheWasteReport>;

export const BudgetReportSchema: z.ZodType<BudgetReport> = z
  .object({
    offloadCount: z.number().int(),
    totalBytes: z.number(),
    byTool: z.array(z.object({ tool: z.string(), count: z.number().int(), bytes: z.number() }).passthrough()),
    byTarget: z
      .object({
        tool_result: z.object({ count: z.number().int(), bytes: z.number() }).passthrough(),
        tool_call_input: z.object({ count: z.number().int(), bytes: z.number() }).passthrough(),
        image: z.object({ count: z.number().int(), bytes: z.number() }).passthrough(),
      })
      .passthrough(),
    largest: z.array(
      z
        .object({
          tool: optionalString,
          target: z.enum(["tool_result", "image", "tool_call_input"]),
          bytes: z.number(),
          artifactRef: z.string(),
        })
        .passthrough(),
    ),
  })
  .passthrough() as unknown as z.ZodType<BudgetReport>;

const UsageTotalsSchema = z
  .object({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
    costUSD: z.number().optional(),
  })
  .passthrough();

export const SessionUsageSummarySchema: z.ZodType<SessionUsageSummary> = z
  .object({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
    costUSD: z.number().optional(),
    direct: UsageTotalsSchema,
    subagents: UsageTotalsSchema,
    subagentRows: z.array(
      z
        .object({
          parentToolCallId: optionalString,
          subagentSessionId: optionalString,
          agentType: optionalString,
          model: optionalString,
          teamRole: optionalString,
          teamMember: optionalString,
          usage: UsageTotalsSchema,
          events: z.number().int(),
        })
        .passthrough(),
    ),
    unpricedEvents: z.number().int(),
    treeBudget: z.object({ budgetUsd: z.number(), usd: z.number(), exceeded: z.boolean() }).passthrough().optional(),
  })
  .passthrough() as unknown as z.ZodType<SessionUsageSummary>;

export const SessionContextReportSchema: z.ZodType<SessionContextReport> = z
  .object({
    totalTokens: z.number(),
    sentTokens: z.number(),
    providerInputTokens: z.number(),
    window: z.number(),
    triggerThreshold: z.number(),
    triggerFraction: z.number(),
    usagePercent: z.number(),
    autoCompactEnabled: z.boolean(),
    byEventType: z.array(z.object({ type: z.string(), tokens: z.number(), count: z.number() }).passthrough()),
    byCategory: z.array(z.object({ category: z.string(), tokens: z.number(), isDeferred: z.boolean().optional() }).passthrough()),
    topFileReads: z.array(z.object({ path: z.string(), reads: z.number(), tokens: z.number() }).passthrough()),
    duplicateReads: z.array(z.object({ path: z.string(), reads: z.number() }).passthrough()),
  })
  .passthrough() as unknown as z.ZodType<SessionContextReport>;

// ---- Providers, connectors, skills, plugins, schedules -----------------------

const ModelCapabilitiesSchema = z
  .object({
    contextWindowMax: z.number().int().positive().optional(),
    contextWindow: z.number().int().positive().optional(),
    modalities: z.array(z.enum(["text", "image", "audio", "video"])).min(1),
    maxOutputTokens: z.number().int().positive().optional(),
    reasoningEffortChoices: z.array(z.string()).optional(),
    truncationPolicy: unknownRecord.optional(),
    retryBudget: unknownRecord.optional(),
    autoCompactScope: unknownRecord.optional(),
    instructionsRef: optionalString,
  })
  .passthrough();

export const RedactedProviderPresetSchema = z
  .object({
    provider: z.enum(["anthropic", "openai", "copilot", "gemini", "azure", "bedrock"]),
    displayName: optionalString,
    baseURL: optionalString,
    hasApiKey: z.boolean(),
    apiKeyHint: optionalString,
    model: optionalString,
    smallModel: optionalString,
    models: z.array(z.string()).optional(),
    apiStyle: z.enum(["chat", "responses"]).optional(),
    bedrockApi: z.enum(["openai", "messages"]).optional(),
    headers: stringRecord.optional(),
    modelCapabilities: z.record(z.string(), ModelCapabilitiesSchema).optional(),
  })
  .passthrough();

export const SelectableModelSchema = z
  .object({
    id: z.string(),
    providerId: z.string(),
    providerLabel: z.string(),
    model: z.string(),
    kind: z.enum(["chat", "small"]),
  })
  .passthrough();

export const ProviderTemplateSchema = z
  .object({
    id: z.string(),
    displayName: z.string(),
    provider: z.enum(["anthropic", "openai", "copilot", "gemini", "azure", "bedrock"]),
    baseURL: optionalString,
    models: z.array(z.string()).optional(),
    smallModel: optionalString,
    apiStyle: z.enum(["chat", "responses"]).optional(),
    bedrockApi: z.enum(["openai", "messages"]).optional(),
    description: optionalString,
    requiresBaseURL: z.boolean().optional(),
  })
  .passthrough();

export const CustomSearchTemplateSchema = z
  .object({
    method: z.enum(["GET", "POST"]).optional(),
    url: z.string(),
    headers: stringRecord.optional(),
    body: optionalString,
    resultsPath: optionalString,
    fields: z.object({ title: optionalString, url: optionalString, snippet: optionalString }).passthrough().optional(),
  })
  .passthrough();

export const SearchEngineTemplateSchema = z
  .object({
    id: z.string(),
    displayName: z.string(),
    description: optionalString,
    signupUrl: optionalString,
    needsKey: z.boolean().optional(),
    keyEnvVar: optionalString,
    template: CustomSearchTemplateSchema,
  })
  .passthrough();

export const ConnectorRecipeSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    category: z.string(),
    kind: z.enum(["tool", "tool+skill", "skill"]),
    docsUrl: optionalString,
    authUrl: optionalString,
    credentials: z.array(
      z
        .object({
          key: z.string(),
          label: z.string(),
          secret: z.boolean().optional(),
          placeholder: optionalString,
          required: z.boolean().optional(),
        })
        .passthrough(),
    ),
    mcp: z
      .object({ name: z.string(), command: z.string(), args: z.array(z.string()).optional(), envFromCredentials: z.array(z.string()).optional() })
      .passthrough()
      .optional(),
    skill: z.object({ name: z.string(), description: z.string(), body: z.string() }).passthrough().optional(),
    securityNotice: z.string(),
  })
  .passthrough();

export const ConnectorStatusSchema = z
  .object({
    id: z.string(),
    installed: z.boolean(),
    enabled: z.boolean(),
    mcpName: optionalString,
    skillName: optionalString,
    skillInstalled: z.boolean().optional(),
  })
  .passthrough();

export const ConnectorListPageSchema: z.ZodType<ConnectorListPage> = z
  .object({
    connectors: z.array(ConnectorRecipeSchema.extend({ status: ConnectorStatusSchema }).passthrough()),
    total: z.number().int(),
    offset: z.number().int(),
    limit: z.number().int(),
  })
  .passthrough() as unknown as z.ZodType<ConnectorListPage>;

export const ManagedSkillSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    state: z.enum(["installed", "available"]),
    enabled: z.boolean(),
    source: z.string().optional(),
    path: optionalString,
    connectorId: optionalString,
    when: optionalString,
  })
  .passthrough();

export const SkillListPageSchema: z.ZodType<SkillListPage> = z
  .object({
    skills: z.array(ManagedSkillSchema),
    total: z.number().int(),
    offset: z.number().int(),
    limit: z.number().int(),
  })
  .passthrough() as unknown as z.ZodType<SkillListPage>;

export const SkillContentSchema: z.ZodType<SkillContent> = z
  .object({
    name: z.string(),
    markdown: z.string(),
    path: z.string(),
    source: optionalString,
    editablePath: z.string(),
    readOnlySource: z.boolean(),
    rootDir: z.string(),
    files: z.array(z.string()),
  })
  .passthrough() as unknown as z.ZodType<SkillContent>;

export const SkillFileContentSchema: z.ZodType<SkillFileContent> = z
  .object({
    name: z.string(),
    relativePath: z.string(),
    content: z.string(),
    rootDir: z.string(),
    readOnlySource: z.boolean(),
  })
  .passthrough() as unknown as z.ZodType<SkillFileContent>;

export const SaveSkillResultSchema: z.ZodType<SaveSkillResult> = z
  .object({
    name: z.string(),
    path: z.string(),
    message: z.string(),
  })
  .passthrough() as unknown as z.ZodType<SaveSkillResult>;

export const InstallSkillArchiveResultSchema: z.ZodType<InstallSkillArchiveResult> = z
  .object({
    names: z.array(z.string()),
    replaced: z.array(z.string()),
    skillPaths: z.array(z.string()),
    message: z.string(),
  })
  .passthrough() as unknown as z.ZodType<InstallSkillArchiveResult>;

export const McpMarketLinkSchema: z.ZodType<McpMarketLink> = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    url: z.string(),
  })
  .passthrough() as unknown as z.ZodType<McpMarketLink>;

export const InstallMcpJsonResultSchema: z.ZodType<InstallMcpJsonResult> = z
  .object({
    mcpConfigPath: z.string(),
    names: z.array(z.string()),
    message: z.string(),
  })
  .passthrough() as unknown as z.ZodType<InstallMcpJsonResult>;

export const InstalledMcpServerSchema: z.ZodType<InstalledMcpServer> = z
  .object({
    name: z.string(),
    enabled: z.boolean(),
    summary: z.string(),
    command: optionalString,
    url: optionalString,
    type: optionalString,
  })
  .passthrough() as unknown as z.ZodType<InstalledMcpServer>;

export const InspectMcpServerResultSchema: z.ZodType<InspectMcpServerResult> = z
  .object({
    name: z.string(),
    connected: z.boolean(),
    tools: z.array(z.object({ name: z.string(), description: z.string() }).passthrough()),
    resources: z.array(z.object({ uri: z.string(), name: z.string(), description: optionalString }).passthrough()),
    prompts: z.array(z.object({ name: z.string(), description: optionalString }).passthrough()),
    error: optionalString,
    needsAuth: z.boolean().optional(),
  })
  .passthrough() as unknown as z.ZodType<InspectMcpServerResult>;

export const ProjectMcpServerSchema: z.ZodType<ProjectMcpServer> = z
  .object({
    name: z.string(),
    summary: z.string(),
    trusted: z.boolean(),
  })
  .passthrough() as unknown as z.ZodType<ProjectMcpServer>;

export const MarketplaceEntrySchema: z.ZodType<MarketplaceEntry> = z
  .object({
    name: z.string(),
    description: z.string(),
    source: z.string(),
    version: optionalString,
    author: optionalString,
    tags: z.array(z.string()).optional(),
  })
  .passthrough() as unknown as z.ZodType<MarketplaceEntry>;

export const PluginCapabilityReportSchema: z.ZodType<PluginCapabilityReport> = z
  .object({
    name: z.string(),
    displayName: optionalString,
    description: z.string(),
    version: z.string(),
    author: optionalString,
    contentHash: z.string(),
    resources: z.object({ skills: z.number().int(), agents: z.number().int(), commands: z.number().int() }).passthrough(),
    hooks: z.array(z.string()),
    mcpServers: z.array(z.string()),
    hasRuntime: z.boolean(),
    runtimeIsolation: z.enum(["isolated", "in-process", "none"]),
    tools: z.array(z.string()),
    toolsPartial: z.boolean(),
    sideEffects: z.array(z.string()),
    sideEffectFree: z.boolean(),
    summary: z.string(),
  })
  .passthrough() as unknown as z.ZodType<PluginCapabilityReport>;

export const ScheduledTaskSchema: z.ZodType<ScheduledTask> = z
  .object({
    id: z.string(),
    title: z.string(),
    prompt: z.string(),
    cwd: z.string(),
    kind: z.enum(["idle", "once", "daily", "weekly", "interval", "cron"]),
    at: optionalString,
    daysOfWeek: z.array(z.number()).optional(),
    cron: optionalString,
    timezone: optionalString,
    runAt: z.number().optional(),
    everyMinutes: z.number().optional(),
    idleAfterMs: z.number().optional(),
    delivery: z.union([z.literal("new_session"), z.object({ sessionId: z.string() }).passthrough()]).optional(),
    paused: z.boolean().optional(),
    endsAt: z.number().optional(),
    model: optionalString,
    providerId: optionalString,
    agentMode: z.enum(["chat", "plan", "agent"]).optional(),
    shellCommand: optionalString,
    shellApproval: z
      .object({ v: z.literal(1), digest: z.string() })
      .passthrough()
      .optional(),
    enabled: z.boolean(),
    createdAt: z.number(),
    lastRunAt: z.number().optional(),
    lastStatus: z.enum(["ok", "error", "skipped"]).optional(),
    lastError: optionalString,
    lastOutput: optionalString,
    runCount: z.number().int().optional(),
    runningPid: z.number().int().optional(),
    runningSince: z.number().optional(),
    queued: z.boolean().optional(),
  })
  .passthrough() as unknown as z.ZodType<ScheduledTask>;

export const McpSummarySchema: z.ZodType<McpSummary> = z
  .object({
    servers: z.array(
      z
        .object({
          name: z.string(),
          connected: z.boolean(),
          tools: z.number().int(),
          resources: z.number().int(),
          prompts: z.number().int(),
        })
        .passthrough(),
    ),
    errors: z.array(z.object({ server: z.string(), message: z.string() }).passthrough()),
    tools: z.array(
      z
        .object({
          server: z.string(),
          name: z.string(),
          description: z.string(),
          inputSchema: unknownRecord,
          outputSchema: unknownRecord.optional(),
          annotations: unknownRecord.optional(),
        })
        .passthrough(),
    ),
    resources: z.array(
      z
        .object({
          server: z.string(),
          uri: z.string(),
          name: z.string(),
          description: optionalString,
          mimeType: optionalString,
        })
        .passthrough(),
    ),
    prompts: z.array(
      z
        .object({
          server: z.string(),
          name: z.string(),
          description: optionalString,
          arguments: z.array(z.object({ name: z.string(), description: optionalString, required: z.boolean().optional() }).passthrough()).optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough() as unknown as z.ZodType<McpSummary>;

export const RuntimeNoteSchema = optionalString;

export const EmptyObjectSchema = z.object({}).strict();

export const OkTrueSchema = z.object({ ok: z.literal(true) }).passthrough();

export const NonEmptyStringSchema = nonEmptyString;

export const StringRecordSchema = stringRecord;
export const NumberRecordSchema = numberRecord;
export const UnknownRecordSchema = unknownRecord;
