/**
 * Public wire-type surface for RPC handlers and clients. Types and constants
 * are defined in {@link ./wireSchemas.js} (Zod single source of truth).
 */

// Types that cross the wire inside registered RPC params/results. They are
// defined in core (or the oauth handler) rather than the zod schemas, but
// clients need them to type those payloads — the barrel is incomplete without
// them.
import type {
  CustomSearchTemplate,
  McpSummary,
  PermissionMode,
  ProviderTemplate,
  ReasoningEffort,
  RedactedProviderPreset,
  SearchEngineTemplate,
  SelectableModel,
} from "@codepilot/core";
import type { SandboxStatusWire } from "./sandboxWire.js";

export type {
  BranchNodeSummary,
  BudgetReport,
  CacheWasteReport,
  CatalogListTab,
  ConnectorListPage,
  CustomSearchTemplate,
  InspectMcpServerResult,
  InstalledMcpServer,
  InstallMcpJsonResult,
  InstallSkillArchiveResult,
  MarketplaceEntry,
  McpMarketLink,
  PermissionMode,
  PermissionPresetName,
  PluginCapabilityReport,
  ProjectMcpServer,
  ProviderName,
  ProviderTemplate,
  ReasoningEffort,
  RedactedProviderPreset,
  SaveSkillResult,
  ScheduledTask,
  SearchEngineTemplate,
  SelectableModel,
  Session,
  SessionContextReport,
  SessionUsageSummary,
  SkillContent,
  SkillFileContent,
  SkillListPage,
  SkillListTab,
  WebSearchConfig,
} from "@codepilot/core";
export type { GatewayStatsSummary } from "../gateway/stats.js";
export type { TerminalShellsResult } from "../terminalHost.js";
export type { DeviceAuthSnapshot } from "./deviceOauth.js";
export type { BrowserHostAttachParams } from "./handlers/browserHost.js";
export type { GatewayGetResult } from "./handlers/gateway.js";
export type { McpOauthState } from "./mcpOpenAuth.js";
export type {
  ChatGptAuthSnapshot,
  CommandInfoRpc,
  CommandsExpandParams,
  CommandsExpandResult,
  CommandsListParams,
  CommandsListResult,
  CompletionCancelParams,
  CompletionCandidate,
  CompletionKind,
  ConfigDeleteProviderParams,
  ConfigResolveModelTargetParams,
  ConfigResolveModelTargetResult,
  ConfigSelectableModelsParams,
  ConfigSelectableModelsResult,
  ConfigSetActiveParams,
  ConfigStartupNoticesResult,
  ConfigUpsertProviderParams,
  CopilotAuthSnapshot,
  CopilotAuthStartParams,
  CopilotAuthState,
  DiagnosticsRequestParams,
  DiagnosticsRequestResult,
  EventParams,
  GitActionParams,
  GitBranchesResult,
  GitCheckoutParams,
  GitCommitMessageResult,
  GitCommitParams,
  GitGenericResult,
  GitPushPullParams,
  InitializeParams,
  InitializeResult,
  InlineCompletionParams,
  InlineCompletionResult,
  McpExposure,
  McpResolveToolExposureParams,
  McpResolveToolExposureResult,
  MethodName,
  MethodParamsMap,
  MethodResultMap,
  PermissionRequestParams,
  PermissionRespondParams,
  PermissionRuleEffect,
  PermissionRuleScope,
  PermissionsAddResult,
  PermissionsEditParams,
  PermissionsListParams,
  PermissionsListResult,
  PermissionsRemoveResult,
  PromptCancelParams,
  PromptFollowupRemoveParams,
  PromptFollowupSendNowParams,
  PromptFollowupUpdateParams,
  PromptResolvedParams,
  PromptResumeParams,
  PromptResumeResult,
  PromptSendParams,
  PromptSendResult,
  ProviderChatGptAuthSubmitParams,
  QuestionRequestParams,
  QuestionRespondParams,
  SandboxEscalationScope,
  SandboxStatusWire,
  SessionBranchParams,
  SessionBranchTreeParams,
  SessionEventsSinceParams,
  SessionEventsSinceResult,
  SessionForkParams,
  SessionGetEnvironmentParams,
  SessionGetEnvironmentResult,
  SessionGetPermissionProfileParams,
  SessionGetPermissionProfileResult,
  SessionGetSandboxStatusParams,
  SessionGetSandboxStatusResult,
  SessionHistoryParams,
  SessionHistoryResult,
  SessionMediaParams,
  SessionMediaResult,
  SessionInvocationLedgerParams,
  SessionInvocationLedgerResult,
  SessionListParams,
  SessionListResult,
  SessionNewParams,
  SessionNewResult,
  SessionResumeParams,
  SessionResumeResult,
  SessionSearchParams,
  SessionSetModelParams,
  SessionSetModeParams,
  SessionSetReasoningEffortParams,
  SessionSubagentControlParams,
  SessionSubagentInterruptResult,
  SessionSubagentListParams,
  SessionSubagentListResult,
  SessionSubagentWaitResult,
  SystemUpdateApplyResult,
  SystemUpdateCheckResult,
  UsageParams,
  WorkspaceBrowseParams,
  WorkspaceBrowseResult,
  WorkspaceChangedParams,
  WorkspaceCompleteParams,
  WorkspaceCompleteResult,
  WorkspaceEntry,
  WorkspaceGitDiffParams,
  WorkspaceGitDiffResult,
  WorkspaceGitStatusResult,
  WorkspaceListParams,
  WorkspaceListResult,
  WorkspacePickFolderResult,
  WorkspaceReadParams,
  WorkspaceReadResult,
  WorkspaceResolveParams,
  WorkspaceResolveResult,
  WorkspaceSearchParams,
  WorkspaceSearchResult,
  WorkspaceStatParams,
  WorkspaceStatResult,
  WorkspaceWatchParams,
  WorkspaceWatchResult,
  WorkspaceWriteParams,
  WorkspaceWriteResult,
} from "./wireSchemas.js";
export {
  ChatGptAuthSnapshotSchema,
  CommandInfoRpcSchema,
  CommandsExpandParamsSchema,
  CommandsExpandResultSchema,
  CommandsListParamsSchema,
  CommandsListResultSchema,
  CompletionCancelParamsSchema,
  CompletionCandidateSchema,
  CompletionKindSchema,
  ConfigDeleteProviderParamsSchema,
  ConfigGetWireResultSchema,
  ConfigResolveModelTargetParamsSchema,
  ConfigResolveModelTargetResultSchema,
  ConfigSelectableModelsParamsSchema,
  ConfigSelectableModelsResultSchema,
  ConfigSetActiveParamsSchema,
  ConfigStartupNoticesResultSchema,
  ConfigUpsertProviderParamsSchema,
  CopilotAuthResultSchema,
  CopilotAuthSnapshotSchema,
  CopilotAuthStartParamsSchema,
  DEFAULT_RESUME_HISTORY_LIMIT,
  DeviceAuthSnapshotSchema,
  DiagnosticsRequestParamsSchema,
  DiagnosticsRequestResultSchema,
  EVENT_SCHEMAS,
  EventParamsSchema,
  EventSchema,
  GatewayGetResultSchema,
  GatewayStatsResultSchema,
  GitActionParamsSchema,
  GitBranchesResultSchema,
  GitCheckoutParamsSchema,
  GitCommitMessageResultSchema,
  GitCommitParamsSchema,
  GitGenericResultSchema,
  GitPushPullParamsSchema,
  InitializeParamsSchema,
  InitializeResultSchema,
  InlineCompletionParamsSchema,
  InlineCompletionResultSchema,
  McpExposureSchema,
  McpResolveToolExposureParamsSchema,
  McpResolveToolExposureResultSchema,
  McpRuntimeWireResultSchema,
  METHOD_PARAM_SCHEMAS,
  METHOD_RESULT_SCHEMAS,
  PermissionRequestParamsSchema,
  PermissionRespondParamsSchema,
  PermissionsAddResultSchema,
  PermissionsEditParamsSchema,
  PermissionsListParamsSchema,
  PermissionsListResultSchema,
  PermissionsRemoveResultSchema,
  PromptCancelParamsSchema,
  PromptFollowupRemoveParamsSchema,
  PromptFollowupSendNowParamsSchema,
  PromptFollowupUpdateParamsSchema,
  PromptResolvedParamsSchema,
  PromptResumeParamsSchema,
  PromptResumeResultSchema,
  PromptSendParamsSchema,
  PromptSendResultSchema,
  ProviderChatGptAuthSubmitParamsSchema,
  QuestionRequestParamsSchema,
  QuestionRespondParamsSchema,
  SandboxEscalationScopeSchema,
  SandboxStatusWireSchema,
  SessionForkParamsSchema,
  SessionGetEndpointWireResultSchema,
  SessionGetEnvironmentParamsSchema,
  SessionGetEnvironmentResultSchema,
  SessionGetPermissionProfileParamsSchema,
  SessionGetPermissionProfileResultSchema,
  SessionGetSandboxStatusParamsSchema,
  SessionGetSandboxStatusResultSchema,
  SessionHistoryParamsSchema,
  SessionHistoryResultSchema,
  SessionMediaParamsSchema,
  SessionMediaResultSchema,
  SessionIdSchema,
  SessionListParamsSchema,
  SessionListResultSchema,
  SessionNewParamsSchema,
  SessionNewResultSchema,
  SessionReloadResultSchema,
  SessionResumeParamsSchema,
  SessionResumeResultSchema,
  SessionSearchParamsSchema,
  SessionSetModelParamsSchema,
  SessionSetModeParamsSchema,
  SessionSetReasoningEffortParamsSchema,
  SystemUpdateApplyResultSchema,
  SystemUpdateCheckResultSchema,
  TerminalShellsResultSchema,
  UsageParamsSchema,
  WIRE_SCHEMA_REGISTRY,
  WorkspaceBrowseParamsSchema,
  WorkspaceBrowseResultSchema,
  WorkspaceChangedParamsSchema,
  WorkspaceCompleteParamsSchema,
  WorkspaceCompleteResultSchema,
  WorkspaceEntrySchema,
  WorkspaceGitDiffParamsSchema,
  WorkspaceGitDiffResultSchema,
  WorkspaceGitStatusResultSchema,
  WorkspaceListParamsSchema,
  WorkspaceListResultSchema,
  WorkspacePickFolderResultSchema,
  WorkspaceReadParamsSchema,
  WorkspaceReadResultSchema,
  WorkspaceResolveParamsSchema,
  WorkspaceResolveResultSchema,
  WorkspaceSearchParamsSchema,
  WorkspaceSearchResultSchema,
  WorkspaceStatParamsSchema,
  WorkspaceStatResultSchema,
  WorkspaceWatchParamsSchema,
  WorkspaceWatchResultSchema,
  WorkspaceWriteParamsSchema,
  WorkspaceWriteResultSchema,
} from "./wireSchemas.js";
export {
  installClientWireValidation,
  installServerWireValidation,
  WIRE_PROTOCOL_VALIDATOR,
} from "./wireValidation.js";

/** Wire result shape pinned for the contract — handler conformance is enforced at registration. */
export type SessionGetEndpointWireResult = {
  model: string;
  providerId?: string | undefined;
  provider?: string | undefined;
  baseURL?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
};

/** Wire result shape pinned for the contract — handler conformance is enforced at registration. */
export type ConfigGetWireResult = {
  active: {
    provider?: string | undefined;
    model?: string | undefined;
    smallModel?: string | undefined;
    baseURL?: string | undefined;
    providerId?: string | undefined;
    hasApiKey: boolean;
    apiKeyHint?: string | undefined;
    onboardedAt?: string | undefined;
  };
  providers: Record<string, RedactedProviderPreset>;
  selectableModels: SelectableModel[];
  templates: ProviderTemplate[];
  imageGen: {
    baseURL?: string | undefined;
    model?: string | undefined;
    enabled: boolean;
    hasApiKey: boolean;
  };
  webSearch: {
    provider?: string | undefined;
    hasApiKey: boolean;
    customUrl?: string | undefined;
    engineId?: string | undefined;
    custom?: CustomSearchTemplate | undefined;
    env?: Record<string, string> | undefined;
    engines: SearchEngineTemplate[];
  };
  sandbox: SandboxStatusWire;
  permissionMode?: PermissionMode | undefined;
  statusLine?: unknown;
  browser: {
    enabled: boolean;
    backend: "auto" | "playwright" | "desktop";
    headless: boolean;
    profile: "isolated" | "persistent";
    allowLocal: boolean;
    tunnel: boolean;
    openLinksIn: "system" | "browser";
    extensions: string[];
  };
};

/** Wire result shape pinned for the contract — handler conformance is enforced at registration. */
export type CopilotAuthStartWireResult = {
  state: "idle" | "pending" | "authorized" | "error";
  error?: string | undefined;
  userCode?: string | undefined;
  verificationUri?: string | undefined;
  expiresIn?: number | undefined;
};

/** Wire result shape pinned for the contract — handler conformance is enforced at registration. */
export type CopilotAuthStatusWireResult = {
  state: "idle" | "pending" | "authorized" | "error";
  error?: string | undefined;
  userCode?: string | undefined;
  verificationUri?: string | undefined;
  expiresIn?: number | undefined;
};

/** Wire result shape pinned for the contract — handler conformance is enforced at registration. */
export type CopilotAuthCancelWireResult = {
  state: "idle" | "pending" | "authorized" | "error";
  error?: string | undefined;
  userCode?: string | undefined;
  verificationUri?: string | undefined;
  expiresIn?: number | undefined;
};

/** Wire result shape pinned for the contract — handler conformance is enforced at registration. */
export type McpRuntimeWireResult = {
  summary: McpSummary;
  disabled: string[];
  configured: string[];
  exposure: Record<string, string>;
  toolExposure: Record<string, Record<string, string>>;
};
