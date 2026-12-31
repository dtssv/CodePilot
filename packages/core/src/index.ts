// ---- Types ----

// ---- Config ----
export { loadConfig } from "@codepilot/config/config.js";
export {
  configJsonSchema,
  mcpJsonSchema,
} from "@codepilot/config/jsonSchema.js";
export {
  clearExitReason,
  consumeExitReason,
  writeExitReason,
} from "@codepilot/platform/exitReason.js";
export type {
  ChatProvider,
  CopilotAuthResult,
  CopilotDeviceCode,
  ProviderMessage,
  ProviderMessageContent,
  ProviderToolDef,
  StreamEvent,
} from "@codepilot/providers";
// ---- Providers ----
export {
  CopilotAuthError,
  pollCopilotDeviceFlow,
  startCopilotDeviceFlow,
  userMessage,
} from "@codepilot/providers";
export type {
  Diagnostic,
  DiagnosticsProvider,
} from "@codepilot/session/tools/index.js";
// ---- Tools ----
export {
  describeSearchBackend,
  killAllJobs,
  reapOrphanedBashProcesses,
} from "@codepilot/session/tools/index.js";
export { lastAssistantText } from "@codepilot/session-store/lastAssistantText.js";
export { runCodeModeChild } from "@codepilot/tools/codeModeRuntime.js";
export type {
  AgentMode,
  CodepilotConfig,
  ContentBlock,
  CustomSearchTemplate,
  Event,
  FollowUpItem,
  GoalRunResult,
  ImageAttachment,
  ImageGenConfig,
  InterruptedRunInfo,
  PermissionDecision,
  PermissionMode,
  PermissionPresetName,
  PermissionProfile,
  PermissionRequest,
  PermissionResolution,
  PermissionRuleScope,
  PlanStep,
  PolicyProvenance,
  PromptFile,
  ProviderName,
  QuestionAnswers,
  QuestionRequest,
  QuestionSource,
  QuestionSpec,
  SandboxConfig,
  SandboxEscalationScope,
  SavedUpload,
  SessionSummary,
  TeamMessageEvent,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
  UsageInfo,
  WebSearchConfig,
  WebSearchProvider,
} from "./types.js";
// Runtime value: the single source of truth for supported provider names.
export { PERMISSION_PRESETS, PROVIDER_NAMES } from "./types.js";

// ---- Permissions ----

export type { SandboxBackend } from "@codepilot/sandbox/sandbox.js";
// ---- Sandbox ----
export {
  buildSandboxUnavailable,
  detectSandboxEnforcement,
  provisionWinAclNetwork,
  proxyNetworkEnforcement,
  resolveSandbox,
} from "@codepilot/sandbox/sandbox.js";

// ---- Hooks ----

// ---- Redaction ----

// ---- Provider fallback ----

// ---- Memory ----
// projectHash is exported from projectState.js (same implementation).

// ---- System prompt ----

// ---- Delivery roots (task deliverable targets; ≠ sandbox writable) ----

// ---- Compaction ----

export type {
  AgentFactoryOptions,
  StepPolicy,
} from "@codepilot/agentloop/agent.js";
// ---- Agent ----
export {
  defaultAgentFactory,
  defaultStepPolicies,
} from "@codepilot/agentloop/agent.js";
export type { ThinkingSegment } from "@codepilot/context/stripThinking.js";
export {
  hasVisibleAssistantContent,
  splitThinking,
  stripThinking,
} from "@codepilot/context/stripThinking.js";
export {
  disabledServerNames,
  setMcpServerEnabledInConfig,
  setMcpServerExposureInConfig,
  setMcpToolExposureInConfig,
} from "@codepilot/mcp/mcpToggle.js";
export type {
  ReasoningEffort,
  ReasoningEffortCaps,
  ReasoningEffortChoice,
} from "@codepilot/providers/reasoningEffort.js";
export {
  REASONING_EFFORT_CHOICES,
  REASONING_EFFORTS,
  reasoningEffortChoicesForModel,
  reasoningEffortFromChoice,
  reasoningEffortToChoice,
} from "@codepilot/providers/reasoningEffort.js";
// ---- MCP ----
export {
  browserHostChannel,
  dispatchBrowserHostEvent,
  registerBrowserHost,
  resetBrowserHostRegistry,
  unregisterBrowserHost,
} from "@codepilot/session/browserHostRegistry.js";

// ---- Agent runtime (pluggable loop) ----
// Example runtimes; importing registers "audit" + "mcts" (inert until used).

// ---- Agent teams (multi-agent collaboration) ----

// ---- Inline (Tab) code completion ----
export {
  buildCompletionPrompt,
  COMPLETION_MAX_TOKENS,
  COMPLETION_SYSTEM_PROMPT,
  cleanCompletion,
  decideCompletionModel,
} from "@codepilot/agentloop/completion.js";
export {
  exportBundleToFile,
  importBundleFromFile,
} from "@codepilot/config/bundle.js";
export type {
  GatewayConfig,
  GatewayProtocol,
  GatewayToken,
  ProviderPreset,
  ResolvedCodepilotConfig,
} from "@codepilot/config/config.js";
// ---- Config (v2 layered loader) ----
// NOTE: `loadConfig` and `mergeConfig` are already exported above in the
// legacy "Config" block; re-exporting them here would be a duplicate.
export { DEFAULT_MODEL_CONTEXT_WINDOW, GatewayConfigSchema, loadConfigWithSources, useProvider } from "@codepilot/config/config.js";
export type { IgnoredSetting } from "@codepilot/config/projectLayer.js";
export { withCallerConfig } from "@codepilot/config/sessionConfig.js";
export { CORE_VERSION } from "@codepilot/config/version.js";
export type { BudgetReport } from "@codepilot/context/budgetStats.js";
export type { CacheWasteReport } from "@codepilot/context/cacheStats.js";
export type {
  SessionUsageSummary,
  SubagentUsageRow,
  UsageTotals,
} from "@codepilot/context/usageAccounting.js";
export { summarizeSessionUsage } from "@codepilot/context/usageAccounting.js";
export { resolveMcpToolExposure } from "@codepilot/mcp/mcpExposure.js";
export type {
  InspectMcpServerResult,
  InstalledMcpServer,
  InstallMcpJsonResult,
  McpMarketLink,
} from "@codepilot/mcp/mcpRegistry.js";
export { signOutMcpServer } from "@codepilot/mcp/mcpRegistry.js";
export type { ProjectMcpServer } from "@codepilot/mcp/mcpTrust.js";
export type { MarketplaceEntry } from "@codepilot/plugins/types.js";
export { loginChatGpt } from "@codepilot/providers/chatgptAuth.js";
export {
  clearChatGptCredential,
  loadOrCreateDeviceId,
  saveChatGptCredential,
} from "@codepilot/providers/chatgptStore.js";
export type { ConnectorListPage } from "@codepilot/providers/connectors.js";
export type { KimiCredential } from "@codepilot/providers/kimiAuth.js";
export {
  pollKimiDeviceAuthorization,
  startKimiDeviceAuthorization,
} from "@codepilot/providers/kimiAuth.js";
export { clearKimiCredential, saveKimiCredential } from "@codepilot/providers/kimiStore.js";
export type {
  ProviderTemplate,
  RemoteModelInfo,
  SelectableModel,
} from "@codepilot/providers/providerCatalog.js";
export {
  applyProviderAndModel,
  deleteUserProvider,
  findProviderIdForFlat,
  listProviderTemplates,
  listRemoteModels,
  listSelectableModels,
  nextProviderId,
  PROVIDER_TEMPLATES,
  persistDiscoveredLocalRuntimes,
  readUserConfigFile,
  redactApiKey,
  redactProviderPreset,
  resolveModelCapabilities,
  resolveModelTarget,
  setUserActiveEndpoint,
  templateToPreset,
  upsertUserProvider,
  writeUserConfigFile,
} from "@codepilot/providers/providerCatalog.js";
export { clearProviderCredential, persistProviderApiKey } from "@codepilot/providers/providerCredentials.js";
export type { RedactedProviderPreset } from "@codepilot/providers/providerRedact.js";
export { ProviderPresetSchema } from "@codepilot/providers/schemaModels.js";
export type { XaiCredential } from "@codepilot/providers/xaiAuth.js";
export {
  pollXaiDeviceAuthorization,
  startXaiDeviceAuthorization,
} from "@codepilot/providers/xaiAuth.js";
export { clearXaiCredential, saveXaiCredential } from "@codepilot/providers/xaiStore.js";
export {
  backendCapabilities,
  networkDegradationNotes,
} from "@codepilot/sandbox/capabilityMatrix.js";
export { takeNetworkDefaultsNotice } from "@codepilot/sandbox/networkNotice.js";
export type {
  AutoResumeGateInput,
  AutoResumeVerdict,
} from "@codepilot/session/autoResume.js";
export {
  AUTO_RESUME_COPY,
  autoResumeVerdict,
  effectivePermissionModeFromEvents,
  UNATTENDED_SAFE_PERMISSION_MODES,
} from "@codepilot/session/autoResume.js";
export { runDetachedSubagent } from "@codepilot/session/detachedRunner.js";
export type {
  SessionEvents,
  SessionFollowUps,
  SessionHistory,
  SessionIdentity,
  SessionIntrospection,
  SessionLifecycle,
  SessionPermissions,
  SessionSandbox,
  SessionSubagents,
  SessionTurns,
} from "@codepilot/session/interfaces.js";
export type { SandboxStatus } from "@codepilot/session/session.js";
// ---- Session ----
// The session module was split into session.ts (the Session class) +
// session-utils.ts (standalone helpers). Both are re-exported here so the
// public API is unchanged.
export { Session } from "@codepilot/session/session.js";
export { defaultBuiltinToolNames } from "@codepilot/session/sessionBuiltins.js";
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
export { recoverSuspendedSessions } from "@codepilot/session/sessionFactory.js";
export {
  buildSingleProvider,
  createSession,
  listActiveGoalSessions,
  listSessions,
  listSessionsPage,
  loadCwdFromDisk,
  normalizeCwd,
  readSessionEventsWithFork,
  renameSession,
  SESSION_ID_PATTERN,
  SESSIONS_DIR,
  sameCwd,
  searchSessions,
  searchSessionsPage,
  setSessionArchived,
  setSessionPinned,
} from "@codepilot/session/sessionUtils.js";
export { abortUserBash } from "@codepilot/session/userBash.js";
export type { BranchFilterMode, BranchNodeSummary } from "@codepilot/session-store/branchTreeView.js";
export {
  buildBranchRows,
  summarizeBranchEvent,
} from "@codepilot/session-store/branchTreeView.js";
export type {
  ToolInvocationLedgerEntry,
  ToolInvocationOutcome,
} from "@codepilot/session-store/invocationLedger.js";
export { buildToolInvocationLedger } from "@codepilot/session-store/invocationLedger.js";
export {
  compressColdSessions,
  sweepSessionRetention,
} from "@codepilot/session-store/sessionHousekeeping.js";
export { readSessionSearchCorpus } from "@codepilot/session-store/sessionIo.js";
export {
  liveSessionLockOwner,
  SessionLockedError,
} from "@codepilot/session-store/sessionLock.js";
export type { InstallSkillArchiveResult } from "@codepilot/skills/skillInstall.js";
export type {
  SaveSkillResult,
  SkillContent,
  SkillFileContent,
  SkillListPage,
} from "@codepilot/skills/skillManage.js";
export type { BackgroundSubagentJob } from "@codepilot/subagent/backgroundJobs.js";
export { projectBackgroundSubagentJobs } from "@codepilot/subagent/backgroundJobs.js";
// ---- Goal ----
export {
  createGoalId,
  driveGoalRounds,
  type GoalProgressStatus,
  type GoalState,
  reconstructGoalState,
  reconstructGoalStates,
  runGoal,
} from "@codepilot/subagent/goal.js";
export {
  GoalLoopDriver,
  type GoalLoopHooks,
  type GoalRequest,
} from "@codepilot/subagent/goalLoopDriver.js";
export type { OutputStyle } from "@codepilot/system-prompt";
export {
  isBroadFolder,
  type ProjectTrust,
  projectTrust,
  setProjectTrust,
} from "@codepilot/trust/projectTrust.js";
export { takeSecretStorageNotice } from "@codepilot/trust/secretCrypto.js";
export {
  applyProjectTrust,
  emitIgnoredProjectSettings,
} from "@codepilot/trust/sessionBind.js";
export {
  artifactSweepIntervalMs,
  gcProjectArtifacts,
  sweepArtifactStores,
} from "@codepilot/workspace/artifactGc.js";
export type { ScheduledTask } from "@codepilot/workspace/scheduledTasks.js";
export { startSchedulerWatcher } from "@codepilot/workspace/scheduledTasks.js";
export type { McpSummary } from "./agent/management.js";
export { runScheduledShellCommand } from "./agent/scheduler.js";

// ---- Bundles (config + resources export/import) ----

// ---- Logger ----

// ---- MCP (extended — adds SSE, resources, prompts, fail-soft) ----
// Note: McpStdioClient, McpManager, mcpToolName, parseMcpToolName,
// McpToolDescriptor, McpInvokeRequest, McpInvokeResult are already
// exported above in the legacy "MCP" block.
export {
  expandMcpPromptCommand,
  listMcpPromptSlashCommands,
} from "@codepilot/mcp/mcp.js";
// ---- Skills ----
export { discoverSkills } from "@codepilot/skills/skills.js";
export type { SlashCommand } from "@codepilot/skills/slashCommands.js";
// ---- Slash commands (custom /name commands from .codepilot/commands/*.md) ----
export {
  discoverSlashCommands,
  findSlashCommand,
  projectCommandToolGrants,
  renderCommandPrompt,
  resolveSlashCommand,
} from "@codepilot/skills/slashCommands.js";
export {
  maybeDownsampleImage,
  mediaTypeForImageBuffer,
  probeImageDimensions,
} from "@codepilot/tools/imageDownsample.js";

// ---- Tokens (estimator + per-model context windows) ----

// ---- Prompt-cache analysis ----

// ---- Audit log (structured tool-call record) ----

// ---- Per-project runtime state (~/.codepilot/projects/<hash>/) ----
export { projectStatePath } from "@codepilot/platform/projectState.js";

// ---- Checkpoints (cross-session memory files) ----

// ---- Snapshots (checkpoint rewind) ----

// ---- MCP marketplace links + paste JSON ----
export {
  authorizeMcpServer,
  inspectMcpServer,
  installMcpJson,
  listInstalledMcpServers,
  listMcpMarkets,
  setMcpServerEnabled,
} from "@codepilot/mcp/mcpRegistry.js";

// ---- Persistent memory management ----
export {
  deleteMemoryFile,
  listMemoryFiles,
  type MemoryFileInfo,
  type MemoryFileScope,
} from "@codepilot/memory/management.js";
// ---- /init project guidance ----
export { initProjectGuidance } from "@codepilot/memory/projectInit.js";
export type { CatalogListTab } from "@codepilot/providers/connectors.js";
// ---- Office connectors (Feishu / DingTalk / …) ----
export {
  installConnector,
  queryConnectorsWithStatus,
  setConnectorEnabled,
  updateConnector,
} from "@codepilot/providers/connectors.js";
// ---- Remote catalogs (GitHub JSON, once-per-day update) ----
export {
  syncModelCostCatalog,
  syncModelReasoningCatalog,
} from "@codepilot/providers/remoteCatalog.js";
export {
  installSkillFromArchive,
  installSkillFromSource,
} from "@codepilot/skills/skillInstall.js";
export type { SkillListTab } from "@codepilot/skills/skillManage.js";

// ---- Skills install / enable / disable ----
export {
  getSkillContent,
  getSkillFile,
  installSkillFromConnector,
  queryManagedSkills,
  SKILL_CREATOR_STARTER_PROMPT,
  saveSkillContent,
  saveSkillFile,
  setSkillEnabled,
} from "@codepilot/skills/skillManage.js";
export type { SearchEngineTemplate } from "@codepilot/tools/searchEngines.js";
export { listSearchEngines } from "@codepilot/tools/searchEngines.js";
// ---- LAN advertise (phone QR) ----
export { listLanIPv4 } from "@codepilot/workspace/netAdvertise.js";
export type { RemoteGrant, RemoteGrantSummary } from "@codepilot/workspace/remoteControl.js";
// ---- One-time QR remote control ----
export {
  listRemoteGrants,
  mintRemotePairing,
  redeemRemotePairing,
  remoteControlStorePath,
  remoteGrantAllows,
  resolveRemoteGrant,
  revokeAllRemoteControl,
  revokeRemoteGrant,
} from "@codepilot/workspace/remoteControl.js";
// ---- Scheduled / idle tasks ----
export {
  addScheduledTask,
  hasPendingScheduledTasks,
  listScheduledTasks,
  removeScheduledTask,
  updateScheduledTask,
} from "@codepilot/workspace/scheduledTasks.js";

// ---- Memory (structured sections) ----

export type { EngineUpdateInfo } from "@codepilot/config/selfUpdate.js";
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
export type {
  RichSessionSummary,
  SessionExportFormat,
} from "@codepilot/session/sessionUtils.js";
// ---- Session (auto-title, search, export, rich summary) ----
export {
  deleteSession,
  exportSession,
} from "@codepilot/session/sessionUtils.js";
export { readGitBranch } from "@codepilot/session-store/eventMeta.js";
export { shareSessionViaGist } from "@codepilot/session-store/sessionShare.js";
export { installProcessGuards } from "./processGuards.js";

// ---- Session internals (split modules — MCP wiring + prompt telemetry) ----

// ---- Goal (checkpoint callback + structured blocked reason) ----

// ---- Worktree isolation for sub-agents ----

// ---- Subagent isolation modes (re-exported from the task tool) ----

// ---- Runtime management & introspection (/mcp /hooks /agents /skills /context) ----
export {
  describeAgents,
  describeHooks,
  describeMcp,
  describeSkills,
  formatAgents,
  formatContext,
  formatHooks,
  formatMcp,
  formatSkills,
} from "./agent/management.js";

// ---- MCP tool-name normalization (64-char limit + hash collision prevention) ----

export type {
  HeadlessOptions,
  HeadlessResult,
  OutputFormat,
} from "@codepilot/agentloop/headless.js";
// ---- Headless (non-interactive / print-mode) output contract ----
export {
  extractFinalAssistantText,
  parseOutputFormat,
  runHeadless,
} from "@codepilot/agentloop/headless.js";
// ---- Keyless transcript replay (test mode, no API key needed) ----
export { ReplayProvider } from "@codepilot/agentloop/replayProvider.js";
export {
  applyReplayOverrides,
  deriveReplayScript,
  firstUserPrompt,
  type ReplayScript,
  type ReplaySidecar,
} from "@codepilot/agentloop/replayScript.js";
export { ScriptedReplayProvider } from "@codepilot/agentloop/scriptedReplayProvider.js";
export type { StatusLineConfig } from "@codepilot/config/statusLine.js";
// ---- Status line (declarative preset or custom script) ----
export {
  buildPayload,
  renderPresetStatusLine,
  runStatusLine,
} from "@codepilot/config/statusLine.js";
export { deriveToolResultReplayFixture } from "@codepilot/kernel/toolResultReplay.js";
export {
  type AnthropicCacheBreakpointReconstruction,
  type AnthropicCachePlacementConfig,
  anthropicCachePlacementConfigFromProviderConfig,
  reconstructAnthropicCacheBreakpoints,
} from "@codepilot/providers/anthropicCache.js";
export {
  buildProviderRequestExport,
  type ComponentFingerprintStatus,
  fingerprintProviderRequestComponents,
  inspectProviderRequests,
  type ProviderRequestComponentComparison,
  type ProviderRequestComponentFingerprints,
  type ProviderRequestExport,
  type ProviderRequestInputManifestLike,
  type ProviderRequestInspection,
  type ProviderRequestWireSnapshot,
  snapshotProviderRequestWire,
} from "@codepilot/providers/requestInspection.js";
// ---- Consistency assertion (model-visible equals logged, debug/test only) ----
export {
  BUILTIN_COMMANDS,
  sharedBuiltinCommands,
} from "@codepilot/skills/builtinCommands.js";
export {
  manifestsForRequestInspection,
  type OfflineRequestReconstruction,
  type OfflineRequestReconstructionResult,
  type RequestChannel,
  type RequestChannelDiagnostic,
  type RequestChannelReconstructionStatus,
  reconstructedCalls,
  reconstructProviderRequestsOffline,
} from "./requestReconstruction.js";

// ---- OpenTelemetry-compatible telemetry (OTLP/HTTP-JSON export) ----

export type { HeadlessSession } from "@codepilot/agentloop/headless.js";
// Test-surface symbols consumed by core test harness.
export { countAssistantTurns } from "@codepilot/agentloop/headless.js";
export { parsePluginManifest } from "@codepilot/plugins/manifestSchema.js";
export type { PluginCapabilityReport } from "@codepilot/plugins/plugins.js";
// ---- Plugins (bundled, distributable extensions + marketplace) ----
export {
  collectPluginProviderTemplates,
  describeMarketplaceEntry,
  discoverPlugins,
  inspectPluginSource,
  installPlugin,
  listPluginMarket,
  pluginResourcePaths,
  pluginSensitiveTrusted,
  searchMarketplace,
  trustPlugin,
  uninstallPlugin,
} from "@codepilot/plugins/plugins.js";
export { PluginTrustStore } from "@codepilot/plugins/pluginsTrust.js";
export {
  applyPluginUserConfigWrite,
  resolvePluginUserConfig,
  validatePluginUserConfigValue,
} from "@codepilot/plugins/userConfig.js";
export {
  formatValidationReport,
  validatePlugin,
  validatePluginLoad,
} from "@codepilot/plugins/validate.js";
export {
  approveProjectMcpServerForCwd,
  listProjectMcpServersForCwd,
} from "@codepilot/session/mcp/sessionBind.js";
export { ArtifactStore as PublishStore } from "@codepilot/workspace/publishables.js";
