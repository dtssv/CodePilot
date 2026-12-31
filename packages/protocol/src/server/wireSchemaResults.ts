/**
 * Runtime Zod schemas for every RPC method result, plus notification/reverse
 * request payloads the server can emit.
 *
 * `METHOD_RESULT_SCHEMAS` is declared with `satisfies Record<keyof
 * typeof METHOD_PARAM_SCHEMAS, z.ZodTypeAny>` so a registered method without
 * a result schema fails compilation; the coverage gate also scans the handler
 * registrations at check time.
 *
 * Remaining distinction: handler registrations still carry local generic
 * parameter/result annotations for server-side body typing, while this
 * registry is the authoritative runtime/JSON-schema contract. The coverage
 * gate proves every registered method has both request and response schemas
 * and every event tag has a concrete payload schema; it does not claim the
 * local generics are derived from Zod. New result shapes should be added here
 * first and then referenced by handlers.
 */

import { z } from "zod";
import {
  EventParamsSchema,
  InitializeResultSchema,
  PermissionProfileWireSchema,
  PermissionRequestParamsSchema,
  PermissionsListResultSchema,
  PromptResolvedParamsSchema,
  PromptResumeResultSchema,
  PromptSendResultSchema,
  SessionEventsSinceResultSchema,
  SessionHistoryResultSchema,
  SessionListResultSchema,
  SessionMediaResultSchema,
  SessionResumeResultSchema,
  SessionSubagentInterruptResultSchema,
  SessionSubagentListResultSchema,
  SessionSubagentWaitResultSchema,
  UsageParamsSchema,
} from "./wireSchemaSession.js";
import {
  ChatGptAuthSnapshotSchema,
  ConfigResolveModelTargetResultSchema,
  ConfigSelectableModelsResultSchema,
  ConfigStartupNoticesResultSchema,
  CopilotAuthSnapshotSchema,
  DiagnosticsRequestParamsSchema,
  DiagnosticsRequestResultSchema,
  McpResolveToolExposureResultSchema,
  SystemUpdateApplyResultSchema,
  SystemUpdateCheckResultSchema,
} from "./wireSchemaSystem.js";
import type { METHOD_PARAM_SCHEMAS } from "./wireSchemas.js";
import {
  BranchNodeSummarySchema,
  BudgetReportSchema,
  CacheWasteReportSchema,
  ConnectorListPageSchema,
  CopilotAuthStateSchema,
  CustomSearchTemplateSchema,
  InspectMcpServerResultSchema,
  InstalledMcpServerSchema,
  InstallMcpJsonResultSchema,
  InstallSkillArchiveResultSchema,
  MarketplaceEntrySchema,
  McpMarketLinkSchema,
  McpSummarySchema,
  OkTrueSchema,
  PermissionModeSchema,
  PluginCapabilityReportSchema,
  ProjectMcpServerSchema,
  ReasoningEffortSchema,
  RedactedProviderPresetSchema,
  SaveSkillResultSchema,
  ScheduledTaskSchema,
  SearchEngineTemplateSchema,
  SelectableModelSchema,
  SessionContextReportSchema,
  SessionUsageSummarySchema,
  SkillContentSchema,
  SkillFileContentSchema,
  SkillListPageSchema,
  ToolInvocationLedgerEntrySchema,
} from "./wireSchemaValues.js";
import {
  CommandsExpandResultSchema,
  CommandsListResultSchema,
  CompletionCancelParamsSchema,
  GitBranchesResultSchema,
  GitCommitMessageResultSchema,
  GitGenericResultSchema,
  InlineCompletionResultSchema,
  SandboxStatusWireSchema,
  WorkspaceBrowseResultSchema,
  WorkspaceChangedParamsSchema,
  WorkspaceCompleteResultSchema,
  WorkspaceGitDiffResultSchema,
  WorkspaceGitStatusResultSchema,
  WorkspaceListResultSchema,
  WorkspacePickFolderResultSchema,
  WorkspaceReadResultSchema,
  WorkspaceResolveResultSchema,
  WorkspaceSearchResultSchema,
  WorkspaceStatResultSchema,
  WorkspaceWatchResultSchema,
  WorkspaceWriteResultSchema,
} from "./wireSchemaWorkspace.js";

const optionalString = z.string().optional();
const stringRecord = z.record(z.string(), z.string());
const zEmpty = z.object({}).strict();

// ---- Gateway / terminal / auth / config --------------------------------------

const GatewayTokenViewSchema = z
  .object({
    id: z.string(),
    label: optionalString,
    hint: optionalString,
    hasPlaintext: z.boolean(),
    createdAt: z.string(),
    expiresAt: optionalString,
    revokedAt: optionalString,
  })
  .passthrough();

const GatewayModelViewSchema = z
  .object({
    id: z.string(),
    providerId: z.string(),
    providerLabel: z.string(),
    model: z.string(),
  })
  .passthrough();

export const GatewayGetResultSchema = z
  .object({
    enabled: z.boolean(),
    endpoint: z.string(),
    maxBodyBytes: z.number().optional(),
    rateLimit: z.object({ rpm: z.number().optional(), tpm: z.number().optional() }).passthrough().optional(),
    models: z.array(GatewayModelViewSchema),
    tokens: z.array(GatewayTokenViewSchema),
  })
  .passthrough();

const GatewayStatsBucketSchema = z
  .object({
    day: z.string(),
    provider: z.string(),
    model: z.string(),
    requests: z.number(),
    ok: z.number(),
    failed: z.number(),
    successRate: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    totalTokens: z.number(),
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number(),
    cacheHitRate: z.number(),
  })
  .passthrough();

export const GatewayStatsResultSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    days: z.number(),
    dayList: z.array(z.string()),
    totals: z
      .object({
        requests: z.number(),
        ok: z.number(),
        failed: z.number(),
        successRate: z.number(),
        inputTokens: z.number(),
        outputTokens: z.number(),
        totalTokens: z.number(),
        cacheReadTokens: z.number(),
        cacheWriteTokens: z.number(),
        cacheHitRate: z.number(),
      })
      .passthrough(),
    buckets: z.array(GatewayStatsBucketSchema),
    endpoints: z.array(
      z.object({ endpoint: z.string(), requests: z.number(), failed: z.number(), successRate: z.number(), totalTokens: z.number() }).passthrough(),
    ),
  })
  .passthrough();

export const TerminalShellsResultSchema = z
  .object({
    platform: z.enum(["darwin", "linux", "win32", "other"]),
    shells: z.array(z.object({ id: z.string(), path: z.string(), label: z.string() }).passthrough()),
  })
  .passthrough();

export const DeviceAuthSnapshotSchema = z
  .object({
    state: CopilotAuthStateSchema,
    providerId: z.string(),
    userCode: optionalString,
    verificationUri: optionalString,
    expiresIn: z.number().optional(),
    error: optionalString,
  })
  .passthrough();

export const ConfigGetWireResultSchema = z
  .object({
    active: z
      .object({
        provider: optionalString,
        model: optionalString,
        smallModel: optionalString,
        baseURL: optionalString,
        providerId: optionalString,
        hasApiKey: z.boolean(),
        apiKeyHint: optionalString,
        onboardedAt: optionalString,
      })
      .passthrough(),
    providers: z.record(z.string(), RedactedProviderPresetSchema),
    selectableModels: z.array(SelectableModelSchema),
    templates: z.array(
      z
        .object({
          id: z.string(),
          displayName: z.string(),
          provider: z.string(),
          baseURL: optionalString,
          models: z.array(z.string()).optional(),
          smallModel: optionalString,
          apiStyle: z.enum(["chat", "responses"]).optional(),
          bedrockApi: z.enum(["openai", "messages"]).optional(),
          description: optionalString,
          requiresBaseURL: z.boolean().optional(),
        })
        .passthrough(),
    ),
    imageGen: z
      .object({
        baseURL: optionalString,
        model: optionalString,
        enabled: z.boolean(),
        hasApiKey: z.boolean(),
      })
      .passthrough(),
    webSearch: z
      .object({
        provider: optionalString,
        hasApiKey: z.boolean(),
        customUrl: optionalString,
        engineId: optionalString,
        custom: CustomSearchTemplateSchema.optional(),
        env: stringRecord.optional(),
        engines: z.array(SearchEngineTemplateSchema),
      })
      .passthrough(),
    sandbox: SandboxStatusWireSchema,
    permissionMode: PermissionModeSchema.optional(),
    statusLine: z.unknown().optional(),
    browser: z
      .object({
        enabled: z.boolean(),
        backend: z.enum(["auto", "playwright", "desktop"]),
        headless: z.boolean(),
        profile: z.enum(["isolated", "persistent"]),
        allowLocal: z.boolean(),
        tunnel: z.boolean(),
        openLinksIn: z.enum(["system", "browser"]),
        extensions: z.array(z.string()),
      })
      .passthrough(),
  })
  .passthrough();

export const CopilotAuthResultSchema = CopilotAuthSnapshotSchema.passthrough();

export const SessionGetEndpointWireResultSchema = z
  .object({
    model: z.string(),
    providerId: optionalString,
    provider: optionalString,
    baseURL: optionalString,
    reasoningEffort: ReasoningEffortSchema.optional(),
  })
  .passthrough();

export const McpRuntimeWireResultSchema = z
  .object({
    summary: McpSummarySchema,
    disabled: z.array(z.string()),
    configured: z.array(z.string()),
    exposure: z.record(z.string(), z.string()),
    toolExposure: z.record(z.string(), z.record(z.string(), z.string())),
  })
  .passthrough();

const PluginUserConfigEntrySchema = z
  .object({
    type: z.enum(["string", "number", "boolean"]),
    title: optionalString,
    description: optionalString,
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    options: z.array(z.string()).optional(),
  })
  .passthrough();

const PluginListEntrySchema = z
  .object({
    name: z.string(),
    description: z.string(),
    version: z.string(),
    source: z.string(),
    enabled: z.boolean(),
    trusted: z.boolean(),
    userConfig: z.record(z.string(), PluginUserConfigEntrySchema).optional(),
    userConfigValues: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  })
  .passthrough();

const ConnectorInstallResultSchema = z
  .object({
    mcpName: optionalString,
    skillPath: optionalString,
    mcpConfigPath: z.string(),
    message: z.string(),
  })
  .passthrough();

const McpOauthResultSchema = z
  .object({
    state: z.enum(["idle", "pending", "authorized", "error"]),
    url: optionalString,
    error: optionalString,
  })
  .passthrough();

const SessionModelsSetResultSchema = z
  .object({
    model: z.string(),
    providerId: optionalString,
    reasoningEffort: ReasoningEffortSchema.optional(),
  })
  .passthrough();

const TrustResultSchema = z
  .object({
    trusted: z.boolean(),
    undecided: z.boolean(),
    resourcesPresent: z.boolean(),
  })
  .passthrough();

const UndoRedoResultSchema = z
  .object({
    restored: z.array(z.string()),
    deleted: z.array(z.string()),
    label: z.string(),
  })
  .passthrough();

const SessionExportResultSchema = z
  .object({
    format: z.enum(["markdown", "jsonl", "invocations", "html"]),
    body: z.string(),
    suggestedName: z.string(),
  })
  .passthrough();

const BranchTreeResultSchema = z
  .object({
    leaf: optionalString,
    nodes: z.array(
      z
        .object({
          id: z.string(),
          parentId: optionalString,
          index: z.number().int(),
          type: z.string(),
          label: z.string(),
          current: z.boolean(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export const SessionReloadResultSchema = z
  .object({
    skills: z.number().int(),
    agents: z.number().int(),
    mcpStarted: z.array(z.string()),
    mcpStopped: z.array(z.string()),
    mcpRestarted: z.array(z.string()),
    runtimeNote: z.string(),
  })
  .passthrough();

// ---- Outbound notifications and reverse requests -----------------------------

export const TerminalDataParamsSchema = z.object({ terminalId: z.string(), data: z.string() }).passthrough();
export const TerminalExitParamsSchema = z.object({ terminalId: z.string(), exitCode: z.number() }).passthrough();
export const McpOauthRequiredParamsSchema = z.object({ name: z.string(), url: z.string() }).passthrough();
export const REVERSE_REQUEST_PARAM_SCHEMAS = {
  "permission/request": PermissionRequestParamsSchema,
  "question/request": z
    .object({
      sessionId: z.string(),
      requestId: z.string(),
      questions: z.array(z.unknown()),
      source: z
        .object({ kind: z.literal("mcp"), server: z.string() })
        .passthrough()
        .optional(),
    })
    .passthrough(),
  "diagnostics/request": DiagnosticsRequestParamsSchema,
} as const;

export const REVERSE_REQUEST_RESULT_SCHEMAS = {
  "permission/request": z
    .object({
      decision: z.union([z.enum(["allow", "deny", "always", "always-project", "always-user"]), z.literal("abort")]).optional(),
      feedback: optionalString,
    })
    .passthrough()
    .optional(),
  "question/request": z
    .object({
      answers: z.union([z.record(z.string(), z.union([z.string(), z.array(z.string())])), z.null()]).optional(),
    })
    .passthrough()
    .optional(),
  "diagnostics/request": DiagnosticsRequestResultSchema,
} as const;

/** Server -> client notifications (except reverse requests). */
export const SERVER_NOTIFICATION_PARAM_SCHEMAS = {
  event: EventParamsSchema,
  "session/usage": UsageParamsSchema,
  "workspace/changed": WorkspaceChangedParamsSchema,
  "terminal/data": TerminalDataParamsSchema,
  "terminal/exit": TerminalExitParamsSchema,
  "mcp/oauth-required": McpOauthRequiredParamsSchema,
  "permission/resolved": PromptResolvedParamsSchema,
  "question/resolved": PromptResolvedParamsSchema,
} as const;

/** Client -> server notifications. */
export const CLIENT_NOTIFICATION_PARAM_SCHEMAS = {
  "completion/cancel": CompletionCancelParamsSchema,
  "browserHost/event": z
    .object({
      sessionId: z.string(),
      attachmentId: z.string().min(1),
      event: z.object({ kind: z.string() }).passthrough(),
    })
    .strict(),
} as const;

// ---- Method result registry --------------------------------------------------

const okTrue = OkTrueSchema;
const empty = zEmpty;
const stringArray = z.array(z.string());
const nonNegative = z.number().nonnegative();

export const METHOD_RESULT_SCHEMAS = {
  initialize: InitializeResultSchema,
  shutdown: empty,
  "mcp/markets": z.object({ markets: z.array(McpMarketLinkSchema) }).passthrough(),
  "mcp/install-json": InstallMcpJsonResultSchema,
  "mcp/list": z.object({ servers: z.array(InstalledMcpServerSchema) }).passthrough(),
  "mcp/set-enabled": z.object({ name: z.string(), enabled: z.boolean(), message: z.string() }).passthrough(),
  "mcp/inspect": InspectMcpServerResultSchema,
  "mcp/list-project": z.object({ servers: z.array(ProjectMcpServerSchema) }).passthrough(),
  "mcp/approve-project": z.object({ name: z.string(), message: z.string() }).passthrough(),
  "mcp/oauth-start": McpOauthResultSchema,
  "mcp/oauth-status": McpOauthResultSchema,
  "mcp/oauth-cancel": McpOauthResultSchema,
  "mcp/runtime": McpRuntimeWireResultSchema,
  "mcp/resolveToolExposure": McpResolveToolExposureResultSchema,
  "mcp/exposure-live": okTrue,
  "mcp/tool-exposure-live": okTrue,
  "mcp/signout-live": z.object({ removed: z.boolean() }).passthrough(),
  "mcp/reconnect": okTrue,
  "mcp/toggle-live": okTrue,
  "plugins/market": z.object({ plugins: z.array(MarketplaceEntrySchema), describe: stringRecord }).passthrough(),
  "plugins/list": z.object({ plugins: z.array(PluginListEntrySchema) }).passthrough(),
  "plugins/setUserConfig": okTrue,
  "plugins/inspect": PluginCapabilityReportSchema,
  "plugins/install": z.object({ name: z.string(), path: z.string() }).passthrough(),
  "plugins/uninstall": z.object({ removed: z.boolean() }).passthrough(),
  "plugins/trust": z.object({ trusted: z.boolean() }).passthrough(),
  "connectors/list": ConnectorListPageSchema,
  "connectors/install": ConnectorInstallResultSchema,
  "connectors/update": ConnectorInstallResultSchema,
  "connectors/set-enabled": z.object({ connectorId: z.string(), enabled: z.boolean(), message: z.string() }).passthrough(),
  "skills/list": SkillListPageSchema,
  "skills/install": z.object({ skillPath: z.string(), message: z.string() }).passthrough(),
  "skills/install-archive": InstallSkillArchiveResultSchema,
  "skills/install-source": InstallSkillArchiveResultSchema,
  "skills/set-enabled": z.object({ name: z.string(), enabled: z.boolean(), message: z.string() }).passthrough(),
  "skills/get": SkillContentSchema,
  "skills/get-file": SkillFileContentSchema,
  "skills/save": SaveSkillResultSchema,
  "skills/save-file": SaveSkillResultSchema,
  "skills/creator-prompt": z.object({ prompt: z.string() }).passthrough(),
  "session/new": z.object({ sessionId: z.string(), instanceId: z.string(), currentSeq: nonNegative }).passthrough(),
  "session/modes/set": empty,
  "permissions/list": PermissionsListResultSchema,
  "permissions/add": z.object({ path: z.string() }),
  "permissions/remove": z.object({ removed: z.boolean() }),
  "session/models/set": SessionModelsSetResultSchema,
  "session/models/setReasoningEffort": z.object({ reasoningEffort: ReasoningEffortSchema.optional() }).passthrough(),
  "session/models/getEndpoint": SessionGetEndpointWireResultSchema,
  "session/introspection/cacheWaste": CacheWasteReportSchema,
  "session/introspection/budgetReport": BudgetReportSchema,
  "session/introspection/usage": SessionUsageSummarySchema,
  "session/resume": SessionResumeResultSchema,
  "session/history": SessionHistoryResultSchema,
  "session/media": SessionMediaResultSchema,
  "session/eventsSince": SessionEventsSinceResultSchema,
  "session/introspection/invocationLedger": z.object({ entries: z.array(ToolInvocationLedgerEntrySchema) }).passthrough(),
  "session/subagents/list": SessionSubagentListResultSchema,
  "session/subagents/wait": SessionSubagentWaitResultSchema,
  "session/subagents/interrupt": SessionSubagentInterruptResultSchema,
  "session/waiting": z
    .object({
      waiting: z.array(z.object({ sessionId: z.string(), kinds: z.array(z.enum(["permission", "question"])) }).passthrough()),
    })
    .passthrough(),
  "session/list": SessionListResultSchema,
  "session/search": SessionListResultSchema,
  "session/pin": okTrue,
  "session/pluginUiState": z.object({ frames: z.array(z.object({ plugin: z.string(), panelId: z.string(), frame: z.unknown() }).passthrough()) }).passthrough(),
  "session/pluginUiEvent": z.object({ ok: z.literal(true), refusal: optionalString }).passthrough(),
  "session/archive": okTrue,
  "session/rename": okTrue,
  "session/delete": okTrue,
  "session/compaction/compact": okTrue,
  "session/gc-artifacts": z.object({ removed: z.number(), bytesReclaimed: z.number(), scanned: z.number(), referenced: z.number() }).passthrough(),
  "session/compaction/clear": z.object({ cleared: z.boolean() }).passthrough(),
  "session/compaction/pinMessage": z.object({ ok: z.boolean(), pinned: stringArray }).passthrough(),
  "session/compaction/report": SessionContextReportSchema,
  "session/compaction/countPrecise": z.object({ inputTokens: z.number() }).nullable(),
  "commands/list": CommandsListResultSchema,
  "commands/expand": CommandsExpandResultSchema,
  "completion/inline": InlineCompletionResultSchema,
  "completion/cancel": z.void(),
  "browserHost/attach": empty,
  "browserHost/event": z.void(),
  "session/user-bash": okTrue,
  "session/browser-direct": okTrue,
  "session/branch-nodes": z.object({ nodes: z.array(BranchNodeSummarySchema), leafId: optionalString }).passthrough(),
  "session/branch-from": okTrue,
  "session/set-label": okTrue,
  "session/project-trust": TrustResultSchema,
  "session/set-project-trust": okTrue,
  "session/abort-user-bash": z.object({ killed: z.number() }).passthrough(),
  "session/lifecycle/reload": SessionReloadResultSchema,
  "session/history/undo": UndoRedoResultSchema,
  "session/history/redo": UndoRedoResultSchema,
  "session/permissions/setMode": z.object({ mode: PermissionModeSchema }).passthrough(),
  "session/permissions/setPreset": z
    .object({
      preset: z.enum(["safe", "standard", "full-access", "supervised-auto"]),
      permissionMode: PermissionModeSchema,
      sandbox: SandboxStatusWireSchema,
    })
    .passthrough(),
  "session/permissions/profile": z.object({ profile: PermissionProfileWireSchema }).passthrough(),
  "session/sandbox/status": z.object({ sandbox: SandboxStatusWireSchema }).passthrough(),
  "session/environment": z
    .object({
      model: z.string(),
      providerId: optionalString,
      provider: optionalString,
      search: z.object({ backend: z.string(), mode: z.enum(["auto", "explicit"]), keyed: z.boolean(), engineId: optionalString }).passthrough(),
      profile: PermissionProfileWireSchema,
    })
    .passthrough(),
  "session/export": SessionExportResultSchema,
  "session/goal": z.object({ accepted: z.literal(true), running: z.boolean() }).passthrough(),
  "session/introspection/describeHooks": z.object({ text: z.string() }).passthrough(),
  "session/introspection/describeAgents": z.object({ text: z.string() }).passthrough(),
  "session/introspection/describeSkills": z.object({ text: z.string() }).passthrough(),
  "session/introspection/commandGrants": z.object({ grants: z.array(z.object({ name: z.string(), allowedTools: stringArray }).passthrough()) }).passthrough(),
  "session/share": z.union([
    z.object({ ok: z.literal(true), gistUrl: z.string(), gistId: z.string() }).passthrough(),
    z.object({ ok: z.literal(false), reason: z.string(), detail: z.string() }).passthrough(),
  ]),
  "session/history/rewindTargets": z.array(z.object({ messageId: z.string(), text: z.string(), ts: z.number().optional() }).passthrough()),
  "session/history/rewind": z
    .object({
      messageId: z.string(),
      text: z.string(),
      turns: z.number(),
      restored: stringArray,
      deleted: stringArray,
    })
    .passthrough(),
  "session/history/editContext": z.object({ target: z.string(), kind: z.enum(["message", "tool_result"]) }).passthrough(),
  "prompt/send": PromptSendResultSchema,
  "prompt/resume": PromptResumeResultSchema,
  "prompt/followup/remove": empty,
  "prompt/followup/update": empty,
  "prompt/followup/sendNow": z.object({ delivery: z.enum(["steered", "started", "queued", "rejected", "missing"]) }).passthrough(),
  "prompt/cancel": empty,
  "permission/explain": z.object({ explanation: z.string() }).passthrough(),
  "permission/respond": empty,
  "question/respond": empty,
  "session/history/fork": z.object({ sessionId: z.string() }).passthrough(),
  "session/history/forkPoints": z
    .object({ points: z.array(z.object({ index: z.number().int(), text: z.string(), id: optionalString }).passthrough()) })
    .passthrough(),
  "session/history/branch": z.object({ leaf: optionalString }).passthrough(),
  "session/history/branchTree": BranchTreeResultSchema,
  "config/get": ConfigGetWireResultSchema,
  "config/resolveModelTarget": ConfigResolveModelTargetResultSchema,
  "config/selectableModels": ConfigSelectableModelsResultSchema,
  "config/startupNotices": ConfigStartupNoticesResultSchema,
  "config/upsertProvider": z.object({ providers: z.record(z.string(), RedactedProviderPresetSchema) }).passthrough(),
  "config/deleteProvider": z.object({ providers: z.record(z.string(), RedactedProviderPresetSchema) }).passthrough(),
  "config/setActive": z.object({ model: z.string(), providerId: z.string() }).passthrough(),
  "config/setImageGen": z
    .object({
      imageGen: z.object({ baseURL: optionalString, model: optionalString, enabled: z.boolean(), hasApiKey: z.boolean() }).passthrough(),
    })
    .passthrough(),
  "provider/copilotAuth-start": CopilotAuthResultSchema,
  "provider/copilotAuth-status": CopilotAuthResultSchema,
  "provider/copilotAuth-cancel": CopilotAuthResultSchema,
  "provider/deviceAuth-start": DeviceAuthSnapshotSchema,
  "provider/deviceAuth-status": DeviceAuthSnapshotSchema,
  "provider/deviceAuth-cancel": DeviceAuthSnapshotSchema,
  "provider/logout": z.object({ removed: z.boolean() }).passthrough(),
  "provider/chatgptAuth-start": ChatGptAuthSnapshotSchema,
  "provider/chatgptAuth-status": ChatGptAuthSnapshotSchema,
  "provider/chatgptAuth-submit": ChatGptAuthSnapshotSchema,
  "provider/chatgptAuth-cancel": ChatGptAuthSnapshotSchema,
  "gateway/get": GatewayGetResultSchema,
  "gateway/set": GatewayGetResultSchema,
  "gateway/tokenCreate": z.object({ token: z.string(), id: z.string(), hint: z.string(), gateway: GatewayGetResultSchema }).passthrough(),
  "gateway/tokenReveal": z.object({ id: z.string(), token: z.string(), hint: optionalString }).passthrough(),
  "gateway/tokenRevoke": GatewayGetResultSchema,
  "gateway/stats": GatewayStatsResultSchema,
  "config/setWebSearch": z
    .object({
      webSearch: z
        .object({
          provider: optionalString,
          hasApiKey: z.boolean(),
          customUrl: optionalString,
          engineId: optionalString,
          custom: CustomSearchTemplateSchema.optional(),
          env: stringRecord.optional(),
        })
        .passthrough(),
    })
    .passthrough(),
  "config/setOnboarded": z.object({ onboardedAt: z.string() }).passthrough(),
  "config/setSandbox": z.object({ sandbox: SandboxStatusWireSchema }).passthrough(),
  "config/setBrowser": z
    .object({
      browser: z
        .object({
          enabled: z.boolean(),
          backend: z.string(),
          headless: z.boolean(),
          profile: z.string(),
          allowLocal: z.boolean(),
          tunnel: z.boolean(),
          openLinksIn: z.string(),
          extensions: stringArray,
        })
        .passthrough(),
    })
    .passthrough(),
  "browser/listImportSources": z.object({ sources: z.array(z.object({ id: z.string(), name: z.string() }).passthrough()) }).passthrough(),
  "browser/importLoginState": z.object({ imported: z.number(), source: z.string() }).passthrough(),
  "config/listRemoteModels": z
    .object({
      models: z.array(
        z
          .object({
            id: z.string(),
            contextWindowMax: z.number().optional(),
            modalities: z.array(z.enum(["text", "image", "audio", "video"])).optional(),
            maxOutputTokens: z.number().optional(),
          })
          .passthrough(),
      ),
    })
    .passthrough(),
  "system/update-check": SystemUpdateCheckResultSchema,
  "system/update-apply": SystemUpdateApplyResultSchema,
  "remote/pair-mint": z
    .object({
      code: z.string(),
      url: z.string(),
      qrPayload: z.string(),
      expiresAt: z.number(),
      qrDataUrl: z.string(),
      rewritten: z.boolean().optional(),
      warning: optionalString,
      lanIp: optionalString,
    })
    .passthrough(),
  "system/lan-ips": z.object({ lanIps: stringArray, bindHostHint: z.string() }).passthrough(),
  "sandbox/provision": z.object({ ok: z.boolean(), message: z.string() }).passthrough(),
  "daemon/shutdown": z.object({ ok: z.boolean() }).passthrough(),
  "remote/pair-redeem": z.object({ token: z.string(), cwd: z.string(), sessionId: optionalString, caps: stringArray }).passthrough(),
  "remote/revoke-all": z.object({ revoked: z.boolean() }).passthrough(),
  "memory/list": z
    .object({
      entries: z.array(
        z
          .object({
            scope: z.enum(["project", "user", "progressive"]),
            name: z.string(),
            size: z.number(),
            updatedAt: z.number(),
            preview: z.string(),
          })
          .passthrough(),
      ),
    })
    .passthrough(),
  "memory/delete": z.object({ removed: z.boolean() }).passthrough(),
  "schedule/list": z.object({ tasks: z.array(ScheduledTaskSchema) }).passthrough(),
  "schedule/add": z.object({ task: ScheduledTaskSchema }).passthrough(),
  "schedule/update": z.object({ task: ScheduledTaskSchema }).passthrough(),
  "schedule/remove": z.object({ removed: z.boolean() }).passthrough(),
  "terminal/list-shells": TerminalShellsResultSchema,
  "terminal/open": z.object({ terminalId: z.string(), shell: z.string() }).passthrough(),
  "terminal/write": empty,
  "terminal/resize": empty,
  "terminal/close": empty,
  "workspace/list": WorkspaceListResultSchema,
  "workspace/pickFolder": WorkspacePickFolderResultSchema,
  "workspace/browse": WorkspaceBrowseResultSchema,
  "workspace/read": WorkspaceReadResultSchema,
  "workspace/resolve": WorkspaceResolveResultSchema,
  "workspace/search": WorkspaceSearchResultSchema,
  "workspace/complete": WorkspaceCompleteResultSchema,
  "workspace/write": WorkspaceWriteResultSchema,
  "workspace/git-status": WorkspaceGitStatusResultSchema,
  "workspace/git-diff": WorkspaceGitDiffResultSchema,
  "git/branches": GitBranchesResultSchema,
  "git/init": GitGenericResultSchema,
  "git/stage": GitGenericResultSchema,
  "git/unstage": GitGenericResultSchema,
  "git/commit": GitGenericResultSchema,
  "git/push": GitGenericResultSchema,
  "git/pull": GitGenericResultSchema,
  "git/fetch": GitGenericResultSchema,
  "git/checkout": GitGenericResultSchema,
  "git/commit-message": GitCommitMessageResultSchema,
  "workspace/trust": TrustResultSchema,
  "workspace/set-trust": TrustResultSchema,
  "workspace/stat": WorkspaceStatResultSchema,
  "workspace/watch": WorkspaceWatchResultSchema,
  "workspace/init": z.object({ path: z.string(), created: z.boolean(), skipped: z.boolean() }).passthrough(),
} as const satisfies Record<keyof typeof METHOD_PARAM_SCHEMAS, z.ZodTypeAny>;

export type MethodResultSchemaMap = typeof METHOD_RESULT_SCHEMAS;
export type MethodName = keyof MethodResultSchemaMap;
export type MethodParamsMap = { [M in MethodName]: z.infer<(typeof METHOD_PARAM_SCHEMAS)[M]> };
export type MethodResultMap = { [M in MethodName]: z.infer<MethodResultSchemaMap[M]> };
