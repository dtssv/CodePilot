// ---- Types ----
export type {
  TextBlock,
  ToolUseBlock,
  ToolResultBlock,
  ContentBlock,
  PlanStep,
  UsageInfo,
  Event,
  InterruptedRunInfo,
  TeamMessageEvent,
  AgentMode,
  PermissionMode,
  PermissionPresetName,
  SandboxConfig,
  WebSearchConfig,
  WebSearchProvider,
  CustomSearchTemplate,
  ImageGenConfig,
  QuestionSpec,
  QuestionRequest,
  QuestionSource,
  QuestionAnswers,
  PermissionRequest,
  PermissionDecision,
  PermissionResolution,
  PermissionProfile,
  SandboxEscalationScope,
  PolicyProvenance,
  PermissionRuleScope,
  CodepilotConfig,
  SessionSummary,
  ImageAttachment,
  PromptFile,
  SavedUpload,
  FollowUpItem,
  GoalRunResult,
  ProviderName,
} from "./types.js";
// Runtime value: the single source of truth for supported provider names.
export { PROVIDER_NAMES } from "./types.js";
export { PERMISSION_PRESETS } from "./types.js";

// ---- Config ----
export { loadConfig } from "@codepilot/config/config.js";
export {
  configJsonSchema,
  mcpJsonSchema,
} from "@codepilot/config/jsonSchema.js";
export {
  writeExitReason,
  consumeExitReason,
  clearExitReason,
} from "@codepilot/platform/exitReason.js";
export { lastAssistantText } from "@codepilot/session-store/lastAssistantText.js";

// ---- Providers ----
export {
  userMessage,
  startCopilotDeviceFlow,
  pollCopilotDeviceFlow,
  CopilotAuthError,
} from "@codepilot/providers";
export type {
  CopilotDeviceCode,
  CopilotAuthResult,
  ChatProvider,
  ProviderMessage,
  ProviderMessageContent,
  ProviderToolDef,
  StreamEvent,
} from "@codepilot/providers";

// ---- Tools ----
export {
  killAllJobs,
  reapOrphanedBashProcesses,
  describeSearchBackend,
} from "@codepilot/session/tools/index.js";
export { runCodeModeChild } from "@codepilot/tools/codeModeRuntime.js";
export type {
  Diagnostic,
  DiagnosticsProvider,
} from "@codepilot/session/tools/index.js";

// ---- Permissions ----

// ---- Sandbox ----
export {
  resolveSandbox,
  detectSandboxEnforcement,
  proxyNetworkEnforcement,
  buildSandboxUnavailable,
} from "@codepilot/sandbox/sandbox.js";
export type { SandboxBackend } from "@codepilot/sandbox/sandbox.js";

// ---- Hooks ----

// ---- Redaction ----

// ---- Provider fallback ----

// ---- Memory ----
// projectHash is exported from projectState.js (same implementation).

// ---- System prompt ----

// ---- Delivery roots (task deliverable targets; ≠ sandbox writable) ----

// ---- Compaction ----

// ---- MCP ----
export {
  registerBrowserHost,
  unregisterBrowserHost,
  dispatchBrowserHostEvent,
  browserHostChannel,
  resetBrowserHostRegistry,
} from "@codepilot/session/browserHostRegistry.js";
export {
  setMcpServerEnabledInConfig,
  setMcpServerExposureInConfig,
  setMcpToolExposureInConfig,
  disabledServerNames,
} from "@codepilot/mcp/mcpToggle.js";

// ---- Agent ----
export {
  defaultAgentFactory,
  defaultStepPolicies,
} from "@codepilot/agentloop/agent.js";
export type {
  AgentFactoryOptions,
  StepPolicy,
} from "@codepilot/agentloop/agent.js";
export {
  stripThinking,
  splitThinking,
  hasVisibleAssistantContent,
} from "@codepilot/context/stripThinking.js";
export type { ThinkingSegment } from "@codepilot/context/stripThinking.js";
export {
  reasoningEffortChoicesForModel,
  reasoningEffortFromChoice,
  reasoningEffortToChoice,
} from "@codepilot/providers/reasoningEffort.js";
export {
  REASONING_EFFORTS,
  REASONING_EFFORT_CHOICES,
} from "@codepilot/providers/reasoningEffort.js";
export type {
  ReasoningEffort,
  ReasoningEffortCaps,
  ReasoningEffortChoice,
} from "@codepilot/providers/reasoningEffort.js";

// ---- Agent runtime (pluggable loop) ----
// Example runtimes; importing registers "audit" + "mcts" (inert until used).

// ---- Agent teams (multi-agent collaboration) ----

// ---- Session ----
// The session module was split into session.ts (the Session class) +
// session-utils.ts (standalone helpers). Both are re-exported here so the
// public API is unchanged.
export { Session } from "@codepilot/session/session.js";
export type {
  SessionCompactionDomain,
  SessionContextReport,
  SessionFollowUpsDomain,
  SessionHistoryDomain,
  SessionIntrospectionDomain,
  SessionLifecycleDomain,
  SessionMetaDomain,
  SessionModelDomain,
  SessionModesDomain,
  SessionPermissionsDomain,
  SessionPublic,
  SessionSandboxDomain,
  SessionSubagentsDomain,
  SessionTurnsDomain,
} from "@codepilot/session/sessionDomains.js";
export type { OutputStyle } from "@codepilot/system-prompt";
export type {
  SessionIdentity,
  SessionLifecycle,
  SessionTurns,
  SessionHistory,
  SessionFollowUps,
  SessionPermissions,
  SessionSandbox,
  SessionEvents,
  SessionSubagents,
  SessionIntrospection,
} from "@codepilot/session/interfaces.js";
export type { SandboxStatus } from "@codepilot/session/session.js";
export {
  liveSessionLockOwner,
  SessionLockedError,
} from "@codepilot/session-store/sessionLock.js";
export {
  gcProjectArtifacts,
  sweepArtifactStores,
  artifactSweepIntervalMs,
} from "@codepilot/workspace/artifactGc.js";
export { buildToolInvocationLedger } from "@codepilot/session-store/invocationLedger.js";
export { projectBackgroundSubagentJobs } from "@codepilot/subagent/backgroundJobs.js";
export type { BackgroundSubagentJob } from "@codepilot/subagent/backgroundJobs.js";
export type {
  ToolInvocationLedgerEntry,
  ToolInvocationOutcome,
} from "@codepilot/session-store/invocationLedger.js";
export {
  buildBranchRows,
  summarizeBranchEvent,
} from "@codepilot/session-store/branchTreeView.js";
export { summarizeSessionUsage } from "@codepilot/context/usageAccounting.js";
export type {
  SessionUsageSummary,
  SubagentUsageRow,
  UsageTotals,
} from "@codepilot/context/usageAccounting.js";
export { abortUserBash } from "@codepilot/session/userBash.js";
export type { BranchNodeSummary } from "@codepilot/session-store/branchTreeView.js";
export {
  createSession,
  listSessions,
  listSessionsPage,
  searchSessions,
  searchSessionsPage,
  setSessionPinned,
  setSessionArchived,
  renameSession,
  SESSIONS_DIR,
  normalizeCwd,
  sameCwd,
  loadCwdFromDisk,
  readSessionEventsWithFork,
  buildSingleProvider,
  SESSION_ID_PATTERN,
} from "@codepilot/session/sessionUtils.js";
export { defaultBuiltinToolNames } from "@codepilot/session/sessionBuiltins.js";

// ---- Goal ----
export {
  runGoal,
  driveGoalRounds,
  createGoalId,
  reconstructGoalState,
  reconstructGoalStates,
  type GoalState,
  type GoalProgressStatus,
} from "@codepilot/subagent/goal.js";
export {
  GoalLoopDriver,
  type GoalLoopHooks,
  type GoalRequest,
} from "@codepilot/subagent/goalLoopDriver.js";

// ---- Inline (Tab) code completion ----
export {
  decideCompletionModel,
  buildCompletionPrompt,
  cleanCompletion,
  COMPLETION_SYSTEM_PROMPT,
  COMPLETION_MAX_TOKENS,
} from "@codepilot/agentloop/completion.js";

// ---- Config (v2 layered loader) ----
// NOTE: `loadConfig` and `mergeConfig` are already exported above in the
// legacy "Config" block; re-exporting them here would be a duplicate.
export {
  loadConfigWithSources,
  useProvider,
  GatewayConfigSchema,
} from "@codepilot/config/config.js";
export { runDetachedSubagent } from "@codepilot/session/detachedRunner.js";
export {
  sweepSessionRetention,
  compressColdSessions,
} from "@codepilot/session-store/sessionHousekeeping.js";
export { startSchedulerWatcher } from "@codepilot/workspace/scheduledTasks.js";
export { runScheduledShellCommand } from "./agent/scheduler.js";
export { signOutMcpServer } from "@codepilot/mcp/mcpRegistry.js";
export {
  clearChatGptCredential,
  loadOrCreateDeviceId,
  saveChatGptCredential,
} from "@codepilot/providers/chatgptStore.js";
export { clearKimiCredential } from "@codepilot/providers/kimiStore.js";
export { clearXaiCredential } from "@codepilot/providers/xaiStore.js";
export {
  exportBundleToFile,
  importBundleFromFile,
} from "@codepilot/config/bundle.js";
export { loginChatGpt } from "@codepilot/providers/chatgptAuth.js";
export { persistProviderApiKey } from "@codepilot/providers/providerCredentials.js";
export { readSessionSearchCorpus } from "@codepilot/session-store/sessionIo.js";
export { resolveMcpToolExposure } from "@codepilot/mcp/mcpExposure.js";
export { takeNetworkDefaultsNotice } from "@codepilot/sandbox/networkNotice.js";
export { takeSecretStorageNotice } from "@codepilot/trust/secretCrypto.js";
export {
  backendCapabilities,
  networkDegradationNotes,
} from "@codepilot/sandbox/capabilityMatrix.js";
export {
  applyProjectTrust,
  emitIgnoredProjectSettings,
} from "@codepilot/trust/sessionBind.js";
export {
  isBroadFolder,
  projectTrust,
  setProjectTrust,
  type ProjectTrust,
} from "@codepilot/trust/projectTrust.js";
export { withCallerConfig } from "@codepilot/config/sessionConfig.js";
export type { IgnoredSetting } from "@codepilot/config/projectLayer.js";
export type { McpSummary } from "./agent/management.js";
export type { BranchFilterMode } from "@codepilot/session-store/branchTreeView.js";
export { CORE_VERSION } from "@codepilot/config/version.js";
export type {
  McpMarketLink,
  InstalledMcpServer,
} from "@codepilot/mcp/mcpRegistry.js";
export type { ProjectMcpServer } from "@codepilot/mcp/mcpTrust.js";
export type { MarketplaceEntry } from "@codepilot/plugins/types.js";
export type { ScheduledTask } from "@codepilot/workspace/scheduledTasks.js";
export type { RedactedProviderPreset } from "@codepilot/providers/providerRedact.js";
export type { CacheWasteReport } from "@codepilot/context/cacheStats.js";
export type { BudgetReport } from "@codepilot/context/budgetStats.js";
export type { ConnectorListPage } from "@codepilot/providers/connectors.js";
export type {
  InspectMcpServerResult,
  InstallMcpJsonResult,
} from "@codepilot/mcp/mcpRegistry.js";
export type {
  SaveSkillResult,
  SkillContent,
  SkillFileContent,
  SkillListPage,
} from "@codepilot/skills/skillManage.js";
export type { InstallSkillArchiveResult } from "@codepilot/skills/skillInstall.js";
export { recoverSuspendedSessions } from "@codepilot/session/sessionFactory.js";
export {
  AUTO_RESUME_COPY,
  UNATTENDED_SAFE_PERMISSION_MODES,
  autoResumeVerdict,
  effectivePermissionModeFromEvents,
} from "@codepilot/session/autoResume.js";
export type {
  AutoResumeGateInput,
  AutoResumeVerdict,
} from "@codepilot/session/autoResume.js";
export { ProviderPresetSchema } from "@codepilot/providers/schemaModels.js";
export type {
  ProviderPreset,
  GatewayConfig,
  GatewayToken,
  GatewayProtocol,
  ResolvedCodepilotConfig,
} from "@codepilot/config/config.js";
export { DEFAULT_MODEL_CONTEXT_WINDOW } from "@codepilot/config/config.js";
export {
  PROVIDER_TEMPLATES,
  listProviderTemplates,
  listSelectableModels,
  findProviderIdForFlat,
  redactApiKey,
  redactProviderPreset,
  applyProviderAndModel,
  readUserConfigFile,
  writeUserConfigFile,
  upsertUserProvider,
  deleteUserProvider,
  setUserActiveEndpoint,
  templateToPreset,
  resolveModelTarget,
  listRemoteModels,
  nextProviderId,
  resolveModelCapabilities,
  persistDiscoveredLocalRuntimes,
} from "@codepilot/providers/providerCatalog.js";
export { clearProviderCredential } from "@codepilot/providers/providerCredentials.js";
export {
  startKimiDeviceAuthorization,
  pollKimiDeviceAuthorization,
} from "@codepilot/providers/kimiAuth.js";
export type { KimiCredential } from "@codepilot/providers/kimiAuth.js";
export { saveKimiCredential } from "@codepilot/providers/kimiStore.js";
export {
  startXaiDeviceAuthorization,
  pollXaiDeviceAuthorization,
} from "@codepilot/providers/xaiAuth.js";
export type { XaiCredential } from "@codepilot/providers/xaiAuth.js";
export { saveXaiCredential } from "@codepilot/providers/xaiStore.js";
export type {
  SelectableModel,
  ProviderTemplate,
  RemoteModelInfo,
} from "@codepilot/providers/providerCatalog.js";

// ---- Bundles (config + resources export/import) ----

// ---- Logger ----

// ---- Skills ----
export { discoverSkills } from "@codepilot/skills/skills.js";

export {
  maybeDownsampleImage,
  mediaTypeForImageBuffer,
  probeImageDimensions,
} from "@codepilot/tools/imageDownsample.js";

// ---- Slash commands (custom /name commands from .codepilot/commands/*.md) ----
export {
  discoverSlashCommands,
  projectCommandToolGrants,
  findSlashCommand,
  renderCommandPrompt,
  resolveSlashCommand,
} from "@codepilot/skills/slashCommands.js";
export type { SlashCommand } from "@codepilot/skills/slashCommands.js";

// ---- MCP (extended — adds SSE, resources, prompts, fail-soft) ----
// Note: McpStdioClient, McpManager, mcpToolName, parseMcpToolName,
// McpToolDescriptor, McpInvokeRequest, McpInvokeResult are already
// exported above in the legacy "MCP" block.
export {
  listMcpPromptSlashCommands,
  expandMcpPromptCommand,
} from "@codepilot/mcp/mcp.js";

// ---- Tokens (estimator + per-model context windows) ----

// ---- Prompt-cache analysis ----

// ---- Audit log (structured tool-call record) ----

// ---- Per-project runtime state (~/.codepilot/projects/<hash>/) ----
export { projectStatePath } from "@codepilot/platform/projectState.js";

// ---- Checkpoints (cross-session memory files) ----

// ---- Snapshots (checkpoint rewind) ----

// ---- /init project guidance ----
export { initProjectGuidance } from "@codepilot/memory/projectInit.js";

// ---- One-time QR remote control ----
export {
  mintRemotePairing,
  redeemRemotePairing,
  resolveRemoteGrant,
  remoteGrantAllows,
  revokeAllRemoteControl,
} from "@codepilot/workspace/remoteControl.js";
export type { RemoteGrant } from "@codepilot/workspace/remoteControl.js";

// ---- Scheduled / idle tasks ----
export {
  listScheduledTasks,
  hasPendingScheduledTasks,
  addScheduledTask,
  updateScheduledTask,
  removeScheduledTask,
} from "@codepilot/workspace/scheduledTasks.js";

// ---- LAN advertise (phone QR) ----
export { listLanIPv4 } from "@codepilot/workspace/netAdvertise.js";

// ---- MCP marketplace links + paste JSON ----
export {
  listMcpMarkets,
  installMcpJson,
  listInstalledMcpServers,
  setMcpServerEnabled,
  inspectMcpServer,
  authorizeMcpServer,
} from "@codepilot/mcp/mcpRegistry.js";

// ---- Office connectors (Feishu / DingTalk / …) ----
export {
  queryConnectorsWithStatus,
  installConnector,
  updateConnector,
  setConnectorEnabled,
} from "@codepilot/providers/connectors.js";

// ---- Skills install / enable / disable ----
export {
  queryManagedSkills,
  installSkillFromConnector,
  setSkillEnabled,
  getSkillContent,
  getSkillFile,
  saveSkillContent,
  saveSkillFile,
  SKILL_CREATOR_STARTER_PROMPT,
} from "@codepilot/skills/skillManage.js";
export {
  installSkillFromArchive,
  installSkillFromSource,
} from "@codepilot/skills/skillInstall.js";
export type { SkillListTab } from "@codepilot/skills/skillManage.js";

// ---- Remote catalogs (GitHub JSON, once-per-day update) ----
export {
  syncModelReasoningCatalog,
  syncModelCostCatalog,
} from "@codepilot/providers/remoteCatalog.js";
export { listSearchEngines } from "@codepilot/tools/searchEngines.js";
export type { SearchEngineTemplate } from "@codepilot/tools/searchEngines.js";
export type { CatalogListTab } from "@codepilot/providers/connectors.js";

// ---- Memory (structured sections) ----

// ---- Session (auto-title, search, export, rich summary) ----
export {
  exportSession,
  deleteSession,
} from "@codepilot/session/sessionUtils.js";
export type {
  RichSessionSummary,
  SessionExportFormat,
} from "@codepilot/session/sessionUtils.js";
export { shareSessionViaGist } from "@codepilot/session-store/sessionShare.js";
export { readGitBranch } from "@codepilot/session-store/eventMeta.js";
export {
  applyUpdate,
  checkEngineUpdate,
  currentInstalledVersion,
  runUpdateCheck,
  startSelfUpdateWatcher,
} from "@codepilot/config/selfUpdate.js";
export {
  importBrowserLoginState,
  listBrowserImportSources,
  persistCookiesToJar,
  readCookieJar,
} from "@codepilot/session/browserLoginState.js";
export { installProcessGuards } from "./processGuards.js";
export type { EngineUpdateInfo } from "@codepilot/config/selfUpdate.js";

// ---- Session internals (split modules — MCP wiring + prompt telemetry) ----

// ---- Goal (checkpoint callback + structured blocked reason) ----

// ---- Worktree isolation for sub-agents ----

// ---- Subagent isolation modes (re-exported from the task tool) ----

// ---- Runtime management & introspection (/mcp /hooks /agents /skills /context) ----
export {
  describeMcp,
  formatMcp,
  describeHooks,
  formatHooks,
  describeAgents,
  formatAgents,
  describeSkills,
  formatSkills,
  formatContext,
} from "./agent/management.js";

// ---- MCP tool-name normalization (64-char limit + hash collision prevention) ----

// ---- Consistency assertion (model-visible equals logged, debug/test only) ----
export {
  BUILTIN_COMMANDS,
  sharedBuiltinCommands,
} from "@codepilot/skills/builtinCommands.js";

// ---- Keyless transcript replay (test mode, no API key needed) ----
export { ReplayProvider } from "@codepilot/agentloop/replayProvider.js";
export { ScriptedReplayProvider } from "@codepilot/agentloop/scriptedReplayProvider.js";
export { deriveToolResultReplayFixture } from "@codepilot/kernel/toolResultReplay.js";
export {
  deriveReplayScript,
  applyReplayOverrides,
  firstUserPrompt,
  type ReplayScript,
  type ReplaySidecar,
} from "@codepilot/agentloop/replayScript.js";
export {
  buildProviderRequestExport,
  fingerprintProviderRequestComponents,
  inspectProviderRequests,
  snapshotProviderRequestWire,
  type ComponentFingerprintStatus,
  type ProviderRequestComponentComparison,
  type ProviderRequestComponentFingerprints,
  type ProviderRequestExport,
  type ProviderRequestInspection,
  type ProviderRequestInputManifestLike,
  type ProviderRequestWireSnapshot,
} from "@codepilot/providers/requestInspection.js";
export {
  reconstructProviderRequestsOffline,
  reconstructedCalls,
  manifestsForRequestInspection,
  type OfflineRequestReconstruction,
  type OfflineRequestReconstructionResult,
  type RequestChannel,
  type RequestChannelDiagnostic,
  type RequestChannelReconstructionStatus,
} from "./requestReconstruction.js";
export {
  reconstructAnthropicCacheBreakpoints,
  anthropicCachePlacementConfigFromProviderConfig,
  type AnthropicCacheBreakpointReconstruction,
  type AnthropicCachePlacementConfig,
} from "@codepilot/providers/anthropicCache.js";

// ---- Headless (non-interactive / print-mode) output contract ----
export {
  runHeadless,
  parseOutputFormat,
  extractFinalAssistantText,
} from "@codepilot/agentloop/headless.js";
export type {
  OutputFormat,
  HeadlessResult,
  HeadlessOptions,
} from "@codepilot/agentloop/headless.js";

// ---- Status line (declarative preset or custom script) ----
export {
  runStatusLine,
  buildPayload,
  renderPresetStatusLine,
} from "@codepilot/config/statusLine.js";
export type { StatusLineConfig } from "@codepilot/config/statusLine.js";

// ---- OpenTelemetry-compatible telemetry (OTLP/HTTP-JSON export) ----

// ---- Plugins (bundled, distributable extensions + marketplace) ----
export {
  discoverPlugins,
  pluginResourcePaths,
  collectPluginProviderTemplates,
  installPlugin,
  inspectPluginSource,
  uninstallPlugin,
  searchMarketplace,
  listPluginMarket,
  describeMarketplaceEntry,
  pluginSensitiveTrusted,
  trustPlugin,
} from "@codepilot/plugins/plugins.js";
export { PluginTrustStore } from "@codepilot/plugins/pluginsTrust.js";
export {
  listProjectMcpServersForCwd,
  approveProjectMcpServerForCwd,
} from "@codepilot/session/mcp/sessionBind.js";
export type { PluginCapabilityReport } from "@codepilot/plugins/plugins.js";
export {
  resolvePluginUserConfig,
  validatePluginUserConfigValue,
  applyPluginUserConfigWrite,
} from "@codepilot/plugins/userConfig.js";
export {
  validatePlugin,
  validatePluginLoad,
  formatValidationReport,
} from "@codepilot/plugins/validate.js";
export { parsePluginManifest } from "@codepilot/plugins/manifestSchema.js";

export { ArtifactStore as PublishStore } from "@codepilot/workspace/publishables.js";

// Test-surface symbols consumed by core test harness.
export { countAssistantTurns } from "@codepilot/agentloop/headless.js";
export type { HeadlessSession } from "@codepilot/agentloop/headless.js";
