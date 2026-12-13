// ---- Types ----
export type {
  TextBlock, ToolUseBlock, ToolResultBlock, ContentBlock, PlanStep, UsageInfo, Event, 
  InterruptedRunInfo, TeamMessageEvent, AgentMode, PermissionMode, PermissionPresetName, 
  SandboxConfig, WebSearchConfig, WebSearchProvider, CustomSearchTemplate, ImageGenConfig, 
  QuestionSpec, QuestionRequest, QuestionAnswers, PermissionRequest, PermissionDecision, 
  PermissionResolution, CodepilotConfig, SessionSummary, ImageAttachment, PromptFile, 
  SavedUpload, FollowUpItem, GoalRunResult, ProviderName
} from "./types.js";
// Runtime value: the single source of truth for supported provider names.
export { PROVIDER_NAMES } from "./types.js";
export { PERMISSION_PRESETS } from "./types.js";

// ---- Config ----
export { loadConfig } from "./config/config.js";
export { configJsonSchema, mcpJsonSchema } from "./config/jsonSchema.js";
export { writeExitReason, consumeExitReason, clearExitReason } from "./session/exitReason.js";
export { lastAssistantText } from "./session/lastAssistantText.js";

// ---- Providers ----
export {
  userMessage, startCopilotDeviceFlow, pollCopilotDeviceFlow, CopilotAuthError
} from "@codepilot/providers/index.js";
export type {
  CopilotDeviceCode, CopilotAuthResult, ChatProvider, ProviderMessage, ProviderMessageContent, 
  ProviderToolDef, StreamEvent
} from "@codepilot/providers/index.js";

// ---- Tools ----
export {
  killAllJobs
} from "./tools/index.js";
export type {
  Diagnostic, DiagnosticsProvider
} from "./tools/index.js";

// ---- Permissions ----

// ---- Sandbox ----
export {
  resolveSandbox, detectSandboxEnforcement, proxyNetworkEnforcement, buildSandboxUnavailable
} from "@codepilot/sandbox/sandbox.js";
export type {
  SandboxBackend
} from "@codepilot/sandbox/sandbox.js";

// ---- Hooks ----

// ---- Redaction ----

// ---- Provider fallback ----

// ---- Memory ----
// projectHash is exported from projectState.js (same implementation).

// ---- System prompt ----

// ---- Delivery roots (task deliverable targets; ≠ sandbox writable) ----

// ---- Compaction ----

// ---- MCP ----
export { setMcpServerEnabledInConfig, setMcpServerExposureInConfig, setMcpToolExposureInConfig, disabledServerNames } from "@codepilot/mcp/mcpToggle.js";

// ---- Agent ----
export {
  defaultAgentFactory, defaultStepPolicies
} from "@codepilot/agentloop/agent.js";
export type {
  AgentFactoryOptions, StepPolicy
} from "@codepilot/agentloop/agent.js";
export { stripThinking, splitThinking, hasVisibleAssistantContent } from "@codepilot/context/stripThinking.js";
export type { ThinkingSegment } from "@codepilot/context/stripThinking.js";
export {
  reasoningEffortChoicesForModel, reasoningEffortFromChoice, reasoningEffortToChoice
} from "./config/reasoningEffort.js";
export { REASONING_EFFORTS, REASONING_EFFORT_CHOICES } from "./config/reasoningEffort.js";
export type {
  ReasoningEffort, ReasoningEffortCaps, ReasoningEffortChoice
} from "./config/reasoningEffort.js";

// ---- Agent runtime (pluggable loop) ----
// Example runtimes; importing registers "audit" + "mcts" (inert until used).

// ---- Agent teams (multi-agent collaboration) ----

// ---- Session ----
// The session module was split into session.ts (the Session class) +
// session-utils.ts (standalone helpers). Both are re-exported here so the
// public API is unchanged.
export { Session } from "./session/session.js";
export type { SessionCompactionDomain, SessionContextReport, SessionFollowUpsDomain, SessionHistoryDomain, SessionIntrospectionDomain, SessionLifecycleDomain, SessionMetaDomain, SessionModelDomain, SessionModesDomain, SessionPermissionsDomain, SessionPublic, SessionSandboxDomain, SessionSubagentsDomain, SessionTurnsDomain } from "./session/sessionDomains.js";
export type { OutputStyle } from "@codepilot/system-prompt/index.js";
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
} from "./session/interfaces.js";
export type { SandboxStatus } from "./session/session.js";
export {
  liveSessionLockOwner, SessionLockedError
} from "./session/sessionLock.js";
export {
  gcProjectArtifacts,
  sweepArtifactStores,
  artifactSweepIntervalMs
} from "@codepilot/workspace/artifactGc.js";
export { buildToolInvocationLedger } from "./session/invocationLedger.js";
export {
  projectBackgroundSubagentJobs
} from "@codepilot/subagent/backgroundJobs.js";
export type { BackgroundSubagentJob } from "@codepilot/subagent/backgroundJobs.js";
export type {
  ToolInvocationLedgerEntry, ToolInvocationOutcome
} from "./session/invocationLedger.js";
export { buildBranchRows, summarizeBranchEvent } from "./session/branchTreeView.js";
export { summarizeSessionUsage } from "./session/usageAccounting.js";
export type { SessionUsageSummary, SubagentUsageRow, UsageTotals } from "./session/usageAccounting.js";
export { abortUserBash } from "./session/userBash.js";
export type { BranchNodeSummary } from "./session/branchTreeView.js";
export {
  createSession, listSessions, setSessionPinned, setSessionArchived, renameSession, 
  SESSIONS_DIR, normalizeCwd, sameCwd, loadCwdFromDisk, readSessionEventsWithFork, 
  buildSingleProvider, SESSION_ID_PATTERN
} from "./session/session-utils.js";

// ---- Goal ----
export { runGoal, driveGoalRounds } from "@codepilot/subagent/goal.js";
export { GoalLoopDriver, type GoalLoopHooks, type GoalRequest } from "@codepilot/subagent/goalLoopDriver.js";

// ---- Inline (Tab) code completion ----
export {
  decideCompletionModel, buildCompletionPrompt, cleanCompletion, COMPLETION_SYSTEM_PROMPT, 
  COMPLETION_MAX_TOKENS
} from "@codepilot/agentloop/completion.js";

// ---- Config (v2 layered loader) ----
// NOTE: `loadConfig` and `mergeConfig` are already exported above in the
// legacy "Config" block; re-exporting them here would be a duplicate.
export {
  loadConfigWithSources, useProvider, GatewayConfigSchema
} from "./config/config.js";
export { runDetachedSubagent } from "./session/detachedRunner.js";
export { sweepSessionRetention, compressColdSessions } from "./session/sessionHousekeeping.js";
export { startSchedulerWatcher } from "./scheduler/scheduledTasks.js";
export { runScheduledShellCommand } from "./agent/scheduler.js";
export { signOutMcpServer } from "./mcp/mcpRegistry.js";
export { clearChatGptCredential, loadOrCreateDeviceId, saveChatGptCredential } from "@codepilot/providers/chatgptStore.js";
export { clearKimiCredential } from "@codepilot/providers/kimiStore.js";
export { clearXaiCredential } from "@codepilot/providers/xaiStore.js";
export { exportBundleToFile, importBundleFromFile } from "./config/bundle.js";
export { loginChatGpt } from "@codepilot/providers/chatgptAuth.js";
export { persistProviderApiKey } from "./config/providerCredentials.js";
export { readSessionSearchCorpus } from "./session/sessionIo.js";
export { resolveMcpToolExposure } from "@codepilot/mcp/mcpExposure.js";
export { takeNetworkDefaultsNotice } from "./config/networkNotice.js";
export { backendCapabilities, networkDegradationNotes } from "@codepilot/sandbox/capabilityMatrix.js";
export { isFolderTrusted, isBroadFolder, trustFolder } from "./folderTrust.js";
export { type McpSummary } from "./agent/management.js";
export { type BranchFilterMode } from "./session/branchTreeView.js";
export { CORE_VERSION } from "./buildinfo/version.js";
export type { McpMarketLink, InstalledMcpServer } from "./mcp/mcpRegistry.js";
export type { ProjectMcpServer } from "@codepilot/mcp/mcpTrust.js";
export type { MarketplaceEntry } from "@codepilot/plugins/types.js";
export type { ScheduledTask } from "./scheduler/scheduledTasks.js";
export type { RedactedProviderPreset } from "./config/providerRedact.js";
export type { CacheWasteReport } from "@codepilot/context/cacheStats.js";
export type { BudgetReport } from "@codepilot/context/budgetStats.js";
export type { ConnectorListPage } from "./config/connectors.js";
export type { InspectMcpServerResult, InstallMcpJsonResult } from "./mcp/mcpRegistry.js";
export type { SaveSkillResult, SkillContent, SkillFileContent, SkillListPage } from "./skills/skillManage.js";
export type { InstallSkillArchiveResult } from "./skills/skillInstall.js";
export { recoverSuspendedSessions } from "./session/sessionFactory.js";
export { ProviderPresetSchema } from "./config/schemaModels.js";
export type {
  ProviderPreset, GatewayConfig, GatewayToken, GatewayProtocol, ResolvedCodepilotConfig
} from "./config/config.js";
export {
  DEFAULT_MODEL_CONTEXT_WINDOW
} from "./config/config.js";
export {
  PROVIDER_TEMPLATES, listProviderTemplates, listSelectableModels, findProviderIdForFlat, 
  redactApiKey, redactProviderPreset, applyProviderAndModel, readUserConfigFile, 
  writeUserConfigFile, upsertUserProvider, deleteUserProvider, setUserActiveEndpoint, 
  templateToPreset, resolveModelTarget, listRemoteModels, nextProviderId, 
  resolveModelCapabilities
} from "./config/providerCatalog.js";
export { clearProviderCredential } from "./config/providerCredentials.js";
export { startKimiDeviceAuthorization, pollKimiDeviceAuthorization } from "@codepilot/providers/kimiAuth.js";
export type { KimiCredential } from "@codepilot/providers/kimiAuth.js";
export { saveKimiCredential } from "@codepilot/providers/kimiStore.js";
export { startXaiDeviceAuthorization, pollXaiDeviceAuthorization } from "@codepilot/providers/xaiAuth.js";
export type { XaiCredential } from "@codepilot/providers/xaiAuth.js";
export { saveXaiCredential } from "@codepilot/providers/xaiStore.js";
export type {
  SelectableModel, ProviderTemplate, RemoteModelInfo
} from "./config/providerCatalog.js";

// ---- Bundles (config + resources export/import) ----

// ---- Logger ----

// ---- Skills ----
export {
  discoverSkills
} from "@codepilot/skills/skills.js";

export { maybeDownsampleImage, mediaTypeForImageBuffer, probeImageDimensions } from "@codepilot/tools/imageDownsample.js";

// ---- Slash commands (custom /name commands from .codepilot/commands/*.md) ----
export {
  discoverSlashCommands, projectCommandToolGrants, findSlashCommand, renderCommandPrompt, 
  resolveSlashCommand
} from "@codepilot/skills/slashCommands.js";
export type {
  SlashCommand
} from "@codepilot/skills/slashCommands.js";

// ---- MCP (extended — adds SSE, resources, prompts, fail-soft) ----
// Note: McpStdioClient, McpManager, mcpToolName, parseMcpToolName,
// McpToolDescriptor, McpInvokeRequest, McpInvokeResult are already
// exported above in the legacy "MCP" block.
export {
  listMcpPromptSlashCommands, expandMcpPromptCommand
} from "./mcp/mcp.js";

// ---- Tokens (estimator + per-model context windows) ----

// ---- Prompt-cache analysis ----

// ---- Audit log (structured tool-call record) ----

// ---- Per-project runtime state (~/.codepilot/projects/<hash>/) ----
export {
  projectStatePath
} from "@codepilot/paths/projectState.js";

// ---- Checkpoints (cross-session memory files) ----

// ---- Snapshots (checkpoint rewind) ----

// ---- /init project guidance ----
export { initProjectGuidance } from "./config/projectInit.js";

// ---- One-time QR remote control ----
export {
  mintRemotePairing, redeemRemotePairing, resolveRemoteGrant, remoteGrantAllows, 
  revokeAllRemoteControl
} from "@codepilot/workspace/remoteControl.js";
export type {
  RemoteGrant
} from "@codepilot/workspace/remoteControl.js";

// ---- Scheduled / idle tasks ----
export {
  listScheduledTasks, hasPendingScheduledTasks, addScheduledTask, updateScheduledTask, removeScheduledTask
} from "./scheduler/scheduledTasks.js";

// ---- LAN advertise (phone QR) ----
export { listLanIPv4 } from "@codepilot/workspace/netAdvertise.js";

// ---- MCP marketplace links + paste JSON ----
export {
  listMcpMarkets, installMcpJson, listInstalledMcpServers, setMcpServerEnabled, 
  inspectMcpServer, authorizeMcpServer
} from "./mcp/mcpRegistry.js";

// ---- Office connectors (Feishu / DingTalk / …) ----
export {
  queryConnectorsWithStatus, installConnector, updateConnector, setConnectorEnabled
} from "./config/connectors.js";

// ---- Skills install / enable / disable ----
export {
  queryManagedSkills, installSkillFromConnector,
  setSkillEnabled, getSkillContent, getSkillFile, saveSkillContent, 
  saveSkillFile, SKILL_CREATOR_STARTER_PROMPT
} from "./skills/skillManage.js";
export { installSkillFromArchive, installSkillFromSource } from "./skills/skillInstall.js";
export type {
  SkillListTab
} from "./skills/skillManage.js";

// ---- Remote catalogs (GitHub JSON, once-per-day update) ----
export {
  syncModelReasoningCatalog, syncModelCostCatalog
} from "./config/remoteCatalog.js";
export { listSearchEngines } from "./config/searchEngines.js";
export type { SearchEngineTemplate } from "./config/searchEngines.js";
export type {
  CatalogListTab
} from "./config/connectors.js";

// ---- Memory (structured sections) ----

// ---- Session (auto-title, search, export, rich summary) ----
export {
  exportSession, deleteSession
} from "./session/session-utils.js";
export type {
  RichSessionSummary, SessionExportFormat
} from "./session/session-utils.js";
export { shareSessionViaGist } from "./session/sessionShare.js";
export { readGitBranch } from "@codepilot/session-store/eventMeta.js";
export {
  applyUpdate, checkEngineUpdate, currentInstalledVersion, runUpdateCheck, 
  startSelfUpdateWatcher
} from "./config/selfUpdate.js";
export { installProcessGuards } from "./processGuards.js";
export type {
  EngineUpdateInfo
} from "./config/selfUpdate.js";

// ---- Session internals (split modules — MCP wiring + prompt telemetry) ----

// ---- Goal (checkpoint callback + structured blocked reason) ----

// ---- Worktree isolation for sub-agents ----

// ---- Subagent isolation modes (re-exported from the task tool) ----

// ---- Runtime management & introspection (/mcp /hooks /agents /skills /context) ----
export {
  describeMcp, formatMcp, describeHooks, formatHooks, describeAgents, formatAgents, 
  describeSkills, formatSkills, formatContext
} from "./agent/management.js";

// ---- MCP tool-name normalization (64-char limit + hash collision prevention) ----

// ---- Consistency assertion (model-visible equals logged, debug/test only) ----
export { BUILTIN_COMMANDS, sharedBuiltinCommands } from "@codepilot/skills/builtinCommands.js";

// ---- Keyless transcript replay (test mode, no API key needed) ----
export { ReplayProvider } from "@codepilot/agentloop/replayProvider.js";
export { ScriptedReplayProvider } from "@codepilot/agentloop/scriptedReplayProvider.js";
export { deriveToolResultReplayFixture } from "@codepilot/agentkernel/toolResultReplay.js";
export {
  deriveReplayScript, applyReplayOverrides, firstUserPrompt, type ReplayScript, 
  type ReplaySidecar
} from "@codepilot/agentloop/replayScript.js";

// ---- Headless (non-interactive / print-mode) output contract ----
export {
  runHeadless, parseOutputFormat, extractFinalAssistantText
} from "@codepilot/agentloop/headless.js";
export type { OutputFormat, HeadlessResult, HeadlessOptions } from "@codepilot/agentloop/headless.js";

// ---- Status line (declarative preset or custom script) ----
export {
  runStatusLine, buildPayload, renderPresetStatusLine
} from "./config/statusLine.js";
export type {
  StatusLineConfig
} from "./config/statusLine.js";

// ---- OpenTelemetry-compatible telemetry (OTLP/HTTP-JSON export) ----

// ---- Plugins (bundled, distributable extensions + marketplace) ----
export {
  discoverPlugins, pluginResourcePaths, collectPluginProviderTemplates, installPlugin, 
  inspectPluginSource, uninstallPlugin, searchMarketplace, listPluginMarket, 
  describeMarketplaceEntry, pluginSensitiveTrusted, trustPlugin
} from "./plugins/plugins.js";
export {
  PluginTrustStore
} from "@codepilot/plugins/plugins-trust.js";
export {
  listProjectMcpServersForCwd, approveProjectMcpServerForCwd
} from "./mcp/sessionBind.js";
export type {
  PluginCapabilityReport
} from "./plugins/plugins.js";

export { ArtifactStore as PublishStore } from "./publish/publishables.js";

// Test-surface symbols consumed by core test harness.
export { countAssistantTurns } from "@codepilot/agentloop/headless.js";
export type { HeadlessSession } from "@codepilot/agentloop/headless.js";
