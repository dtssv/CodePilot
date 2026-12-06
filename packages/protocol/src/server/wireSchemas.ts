/**
 * Single source of truth for JSON-RPC wire param/result shapes on the headless
 * protocol server. Zod schemas drive runtime validation affordances and JSON
 * Schema export; inferred types are the public TypeScript API.
 */

import { SESSION_ID_PATTERN } from "@codepilot/core";
import { z } from "zod";

/** Session ids name files under ~/.codepilot/sessions — core enforces the same
 * pattern in sessionPaths; reject traversal at the wire boundary too. */
const SessionId = z.string().regex(SESSION_ID_PATTERN, "invalid session id");
export const SessionIdSchema = SessionId;

import type {
  AgentMode,
  QuestionRequest as CoreQuestionRequest,
  Diagnostic,
  EngineUpdateInfo,
  Event,
  PermissionDecision,
  PermissionMode,
  ProviderPreset,
  ReasoningEffort,
  RichSessionSummary,
  ToolInvocationLedgerEntry,
  UsageInfo,
} from "@codepilot/core";

/** Passthrough for core session/history event payloads (validated in core). */
const zEvent = z.custom<Event>(() => true);
const zUsageInfo = z.custom<UsageInfo>(() => true);
const zRichSessionSummary = z.custom<RichSessionSummary>(() => true);
const zToolInvocationLedgerEntry = z.custom<ToolInvocationLedgerEntry>(() => true);
const zDiagnostic = z.custom<Diagnostic>(() => true);
const zEngineUpdateInfo = z.custom<EngineUpdateInfo>(() => true);
const zProviderPreset = z.custom<ProviderPreset>(() => true);
const zQuestionSpecs = z.custom<CoreQuestionRequest["questions"]>(() => true);

const AgentModeSchema = z.enum(["chat", "plan", "agent"]) satisfies z.ZodType<AgentMode>;
const PermissionModeSchema = z.enum([
  "ask",
  "auto-edit",
  "yolo",
  "auto",
  "dont-ask",
]) satisfies z.ZodType<PermissionMode>;
const ReasoningEffortSchema = z.enum([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]) satisfies z.ZodType<ReasoningEffort>;
const PermissionDecisionSchema = z.enum([
  "allow",
  "deny",
  "always",
  "always-project",
]) satisfies z.ZodType<PermissionDecision>;
const CopilotAuthStateSchema = z.enum(["idle", "pending", "authorized", "error"]);
export const CompletionKindSchema = z.enum(["file", "dir", "mcp", "git", "skill"]);
const CommandSourceSchema = z.enum(["builtin", "project", "user", "plugin", "mcp"]);
const CommandKindSchema = z.enum(["local", "prompt"]);
const PermissionRuleScopeSchema = z.enum(["repo", "user"]);
const PermissionRuleEffectSchema = z.enum(["allow", "ask", "deny"]);
const WorkspaceEntryKindSchema = z.enum(["file", "directory"]);
const WorkspaceEncodingSchema = z.enum(["utf8", "base64"]);
const PromptDeliverySchema = z.enum(["auto", "queue", "steer", "interrupt"]);
const PromptSendDeliveryResultSchema = z.enum(["started", "queued", "steered", "rejected"]);
const PromptResumeDeliveryResultSchema = z.enum(["started", "queued", "noop"]);
const ServerChannelSchema = z.literal("engine");

export const EventParamsSchema = z.object({
  sessionId: SessionId,
  event: zEvent,
  // Monotonic per-session cursor assigned at the server relay. Absent only
  // from servers predating the cursor — clients must treat a missing seq as
  // "cursor unknown" and fall back to full history on reconnect.
  seq: z.number().int().positive().optional(),
});
export type EventParams = z.infer<typeof EventParamsSchema>;

export const UsageParamsSchema = z.object({
  sessionId: SessionId,
  usage: zUsageInfo,
});
export type UsageParams = z.infer<typeof UsageParamsSchema>;

export const SessionEventsSinceParamsSchema = z.object({
  sessionId: SessionId,
  sinceSeq: z.number().int().nonnegative(),
});
export type SessionEventsSinceParams = z.infer<typeof SessionEventsSinceParamsSchema>;
export const SessionEventsSinceResultSchema = z.object({
  events: z.array(z.object({ seq: z.number().int().positive(), event: zEvent })),
  currentSeq: z.number().int().nonnegative(),
  reset: z.boolean(),
});
export type SessionEventsSinceResult = z.infer<typeof SessionEventsSinceResultSchema>;

export const InitializeParamsSchema = z.object({
  protocolVersion: z.number().int().nonnegative(),
  // Both are optional on the wire: a minimal client (e.g. the Desktop engine
  // probe) only negotiates the version, and the handler defaults them.
  cwd: z.string().optional(),
  permissionMode: PermissionModeSchema.optional(),
  clientInfo: z.object({ name: z.string(), version: z.string() }),
  // Hard requirements the client cannot operate without: the handshake fails
  // with a typed error listing every missing key rather than letting feature
  // calls fail later with opaque RPC errors. Absent = no requirements.
  requiredFeatures: z.array(z.string()).optional(),
  // What the client can handle, as keys mirroring the server `features` map —
  // absent key means the legacy/default behavior, so pre-capability clients
  // are unaffected; only an explicit `false` narrows server behavior.
  clientCapabilities: z.record(z.string(), z.boolean()).optional(),
});
export type InitializeParams = z.infer<typeof InitializeParamsSchema>;

export const InitializeResultSchema = z.object({
  protocolVersion: z.number().int().nonnegative(),
  // Additive-change counter within the negotiated major (informational;
  // absent from older servers).
  protocolMinor: z.number().int().nonnegative().optional(),
  capabilities: z.object({
    tools: z.array(z.string()),
    providers: z.array(z.string()),
    modes: z.array(AgentModeSchema),
    config: z.boolean().optional(),
    setModel: z.boolean().optional(),
    workspacePick: z.boolean().optional(),
    remoteControl: z.boolean().optional(),
    git: z.boolean().optional(),
    // Fine-grained feature advertisement. Absent key = unsupported; clients
    // must gate with featureSupported()/missingFeatures() rather than version
    // strings.
    features: z.record(z.string(), z.boolean()).optional(),
  }),
  serverInfo: z
    .object({
      name: z.string(),
      version: z.string(),
      channel: ServerChannelSchema,
    })
    .optional(),
});
export type InitializeResult = z.infer<typeof InitializeResultSchema>;

export const SystemUpdateCheckResultSchema = z.object({
  engine: zEngineUpdateInfo,
});
export type SystemUpdateCheckResult = z.infer<typeof SystemUpdateCheckResultSchema>;

export const SystemUpdateApplyResultSchema = z.object({
  applied: z.boolean(),
  version: z.string(),
  message: z.string().optional(),
});
export type SystemUpdateApplyResult = z.infer<typeof SystemUpdateApplyResultSchema>;

export const SessionSetModelParamsSchema = z.object({
  sessionId: SessionId,
  model: z.string(),
  providerId: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
});
export type SessionSetModelParams = z.infer<typeof SessionSetModelParamsSchema>;

export const SessionSetReasoningEffortParamsSchema = z.object({
  sessionId: SessionId,
  reasoningEffort: ReasoningEffortSchema.nullable(),
});
export type SessionSetReasoningEffortParams = z.infer<
  typeof SessionSetReasoningEffortParamsSchema
>;

export const ConfigUpsertProviderParamsSchema = z.object({
  id: z.string(),
  preset: zProviderPreset,
  setActive: z.boolean().optional(),
  sessionId: SessionId.optional(),
});
export type ConfigUpsertProviderParams = z.infer<typeof ConfigUpsertProviderParamsSchema>;

export const ConfigDeleteProviderParamsSchema = z.object({
  id: z.string(),
});
export type ConfigDeleteProviderParams = z.infer<typeof ConfigDeleteProviderParamsSchema>;

export const CopilotAuthSnapshotSchema = z.object({
  state: CopilotAuthStateSchema,
  userCode: z.string().optional(),
  verificationUri: z.string().optional(),
  expiresIn: z.number().optional(),
  error: z.string().optional(),
});
export type CopilotAuthSnapshot = z.infer<typeof CopilotAuthSnapshotSchema>;
export type CopilotAuthState = z.infer<typeof CopilotAuthStateSchema>;

export const CopilotAuthStartParamsSchema = z.object({
  clientId: z.string().optional(),
  providerId: z.string().optional(),
});
export type CopilotAuthStartParams = z.infer<typeof CopilotAuthStartParamsSchema>;

export const ConfigSetActiveParamsSchema = z.object({
  providerId: z.string(),
  model: z.string().optional(),
  sessionId: SessionId.optional(),
  persist: z.boolean().optional(),
});
export type ConfigSetActiveParams = z.infer<typeof ConfigSetActiveParamsSchema>;

export const SessionNewParamsSchema = z.object({
  cwd: z.string().optional(),
  model: z.string().optional(),
  systemPromptExtra: z.string().optional(),
  agentMode: AgentModeSchema.optional(),
});
export type SessionNewParams = z.infer<typeof SessionNewParamsSchema>;

export const DEFAULT_RESUME_HISTORY_LIMIT = 250;

export const SessionResumeParamsSchema = z.object({
  sessionId: SessionId,
  readOnly: z.boolean().optional(),
  historyLimit: z.number().int().optional(),
});
export type SessionResumeParams = z.infer<typeof SessionResumeParamsSchema>;

export const SessionResumeResultSchema = z.object({
  sessionId: SessionId,
  events: z.array(zEvent),
  readOnly: z.boolean().optional(),
  historyTruncated: z.boolean().optional(),
  historyBefore: z.number().int().optional(),
});
export type SessionResumeResult = z.infer<typeof SessionResumeResultSchema>;

export const SessionHistoryParamsSchema = z.object({
  sessionId: SessionId,
  before: z.number().int(),
  limit: z.number().int().optional(),
});
export type SessionHistoryParams = z.infer<typeof SessionHistoryParamsSchema>;

export const SessionHistoryResultSchema = z.object({
  events: z.array(zEvent),
  historyTruncated: z.boolean(),
  historyBefore: z.number().int().optional(),
});
export type SessionHistoryResult = z.infer<typeof SessionHistoryResultSchema>;

export const SessionInvocationLedgerParamsSchema = z.object({ sessionId: SessionId });
export type SessionInvocationLedgerParams = z.infer<typeof SessionInvocationLedgerParamsSchema>;

export const SessionInvocationLedgerResultSchema = z.object({
  entries: z.array(zToolInvocationLedgerEntry),
});
export type SessionInvocationLedgerResult = z.infer<typeof SessionInvocationLedgerResultSchema>;

export const BackgroundSubagentJobSchema = z.object({
  sessionId: z.string(),
  parentToolCallId: z.string(),
  index: z.number().int(),
  objective: z.string(),
  runSeq: z.number().int().optional(),
  status: z.enum(["running", "ok", "failed", "interrupted"]),
  startedAt: z.number().optional(),
  updatedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  summary: z.string().optional(),
  steps: z.number().int().optional(),
  live: z.boolean(),
  reconciled: z.boolean().optional(),
});
export type BackgroundSubagentJobWire = z.infer<typeof BackgroundSubagentJobSchema>;

export const SessionSubagentListParamsSchema = z.object({ sessionId: SessionId });
export type SessionSubagentListParams = z.infer<typeof SessionSubagentListParamsSchema>;
export const SessionSubagentListResultSchema = z.object({
  jobs: z.array(BackgroundSubagentJobSchema),
});
export type SessionSubagentListResult = z.infer<typeof SessionSubagentListResultSchema>;

export const SessionSubagentControlParamsSchema = z.object({
  sessionId: SessionId,
  subagentSessionId: z.string().min(1),
});
export type SessionSubagentControlParams = z.infer<typeof SessionSubagentControlParamsSchema>;
export const SessionSubagentWaitResultSchema = z.object({
  job: BackgroundSubagentJobSchema.nullable(),
});
export type SessionSubagentWaitResult = z.infer<typeof SessionSubagentWaitResultSchema>;
export const SessionSubagentInterruptResultSchema = z.object({
  interrupted: z.boolean(),
  job: BackgroundSubagentJobSchema.nullable(),
});
export type SessionSubagentInterruptResult = z.infer<typeof SessionSubagentInterruptResultSchema>;

export const SessionListResultSchema = z.object({
  sessions: z.array(zRichSessionSummary),
});
export type SessionListResult = z.infer<typeof SessionListResultSchema>;

export const WorkspaceListParamsSchema = z.object({
  path: z.string().optional(),
  cwd: z.string().optional(),
});
export type WorkspaceListParams = z.infer<typeof WorkspaceListParamsSchema>;

export const WorkspaceEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: WorkspaceEntryKindSchema,
  size: z.number().optional(),
});
export type WorkspaceEntry = z.infer<typeof WorkspaceEntrySchema>;

export const WorkspaceListResultSchema = z.object({
  path: z.string(),
  entries: z.array(WorkspaceEntrySchema),
});
export type WorkspaceListResult = z.infer<typeof WorkspaceListResultSchema>;

export const WorkspacePickFolderResultSchema = z.object({
  path: z.string().nullable(),
  supported: z.boolean(),
});
export type WorkspacePickFolderResult = z.infer<typeof WorkspacePickFolderResultSchema>;

export const WorkspaceBrowseParamsSchema = z.object({
  path: z.string().optional(),
  cwd: z.string().optional(),
});
export type WorkspaceBrowseParams = z.infer<typeof WorkspaceBrowseParamsSchema>;

const WorkspaceBrowseEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: WorkspaceEntryKindSchema,
});

export const WorkspaceBrowseResultSchema = z.object({
  path: z.string(),
  parent: z.string().optional(),
  entries: z.array(WorkspaceBrowseEntrySchema),
  roots: z.array(z.object({ label: z.string(), path: z.string() })),
});
export type WorkspaceBrowseResult = z.infer<typeof WorkspaceBrowseResultSchema>;

export const WorkspaceReadParamsSchema = z.object({
  path: z.string(),
  cwd: z.string().optional(),
});
export type WorkspaceReadParams = z.infer<typeof WorkspaceReadParamsSchema>;

export const WorkspaceReadResultSchema = z.object({
  path: z.string(),
  content: z.string(),
  size: z.number(),
  hash: z.string(),
  truncated: z.boolean(),
  encoding: WorkspaceEncodingSchema.optional(),
  mediaType: z.string().optional(),
  /** Set to "directory" when the requested path is a folder: `content` is
   * empty and `entries` carries one level of its listing, so the preview can
   * show contents instead of failing with EISDIR. Omitted for files. */
  kind: WorkspaceEntryKindSchema.optional(),
  entries: z.array(WorkspaceEntrySchema).optional(),
});
export type WorkspaceReadResult = z.infer<typeof WorkspaceReadResultSchema>;

export const WorkspaceSearchParamsSchema = z.object({
  query: z.string(),
  path: z.string().optional(),
  maxResults: z.number().int().optional(),
  cwd: z.string().optional(),
});
export type WorkspaceSearchParams = z.infer<typeof WorkspaceSearchParamsSchema>;

export const WorkspaceSearchResultSchema = z.object({
  matches: z.array(
    z.object({ path: z.string(), line: z.number().int(), text: z.string() }),
  ),
  truncated: z.boolean(),
});
export type WorkspaceSearchResult = z.infer<typeof WorkspaceSearchResultSchema>;

export const CommandsListParamsSchema = z.object({
  cwd: z.string().optional(),
});
export type CommandsListParams = z.infer<typeof CommandsListParamsSchema>;

export const CommandInfoRpcSchema = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string().optional(),
  source: CommandSourceSchema,
  kind: CommandKindSchema,
});
export type CommandInfoRpc = z.infer<typeof CommandInfoRpcSchema>;

export const CommandsListResultSchema = z.object({
  commands: z.array(CommandInfoRpcSchema),
  warnings: z.array(z.string()),
});
export type CommandsListResult = z.infer<typeof CommandsListResultSchema>;

export const CommandsExpandParamsSchema = z.object({
  name: z.string(),
  args: z.string().optional(),
  cwd: z.string().optional(),
});
export type CommandsExpandParams = z.infer<typeof CommandsExpandParamsSchema>;

export const CommandsExpandResultSchema = z.object({
  prompt: z.string(),
  model: z.string().optional(),
  allowedTools: z.array(z.string()).optional(),
  source: CommandSourceSchema,
});
export type CommandsExpandResult = z.infer<typeof CommandsExpandResultSchema>;

export type CompletionKind = z.infer<typeof CompletionKindSchema>;

export const WorkspaceCompleteParamsSchema = z.object({
  query: z.string(),
  kinds: z.array(CompletionKindSchema).optional(),
  maxResults: z.number().int().optional(),
  cwd: z.string().optional(),
});
export type WorkspaceCompleteParams = z.infer<typeof WorkspaceCompleteParamsSchema>;

export const CompletionCandidateSchema = z.object({
  kind: CompletionKindSchema,
  value: z.string(),
  label: z.string(),
  detail: z.string().optional(),
});
export type CompletionCandidate = z.infer<typeof CompletionCandidateSchema>;

export const WorkspaceCompleteResultSchema = z.object({
  candidates: z.array(CompletionCandidateSchema),
  truncated: z.boolean().optional(),
});
export type WorkspaceCompleteResult = z.infer<typeof WorkspaceCompleteResultSchema>;

export const WorkspaceResolveParamsSchema = z.object({
  path: z.string(),
  cwd: z.string().optional(),
});
export type WorkspaceResolveParams = z.infer<typeof WorkspaceResolveParamsSchema>;

export const WorkspaceResolveResultSchema = z.object({
  path: z.string(),
  absolute: z.string(),
  exists: z.boolean(),
});
export type WorkspaceResolveResult = z.infer<typeof WorkspaceResolveResultSchema>;

export const WorkspaceWriteParamsSchema = z.object({
  path: z.string(),
  content: z.string(),
  expectedSize: z.number().optional(),
  expectedHash: z.string().optional(),
  cwd: z.string().optional(),
});
export type WorkspaceWriteParams = z.infer<typeof WorkspaceWriteParamsSchema>;

export const WorkspaceWriteResultSchema = z.object({
  path: z.string(),
  size: z.number(),
  hash: z.string(),
});
export type WorkspaceWriteResult = z.infer<typeof WorkspaceWriteResultSchema>;

export const WorkspaceGitStatusResultSchema = z.object({
  branch: z.string(),
  files: z.array(
    z.object({
      path: z.string(),
      index: z.string(),
      worktree: z.string(),
      status: z.string(),
    }),
  ),
});
export type WorkspaceGitStatusResult = z.infer<typeof WorkspaceGitStatusResultSchema>;

export const WorkspaceGitDiffParamsSchema = z.object({
  path: z.string().optional(),
  staged: z.boolean().optional(),
  cwd: z.string().optional(),
});
export type WorkspaceGitDiffParams = z.infer<typeof WorkspaceGitDiffParamsSchema>;

export const WorkspaceGitDiffResultSchema = z.object({
  path: z.string().optional(),
  diff: z.string(),
  truncated: z.boolean(),
});
export type WorkspaceGitDiffResult = z.infer<typeof WorkspaceGitDiffResultSchema>;

export const GitBranchesResultSchema = z.object({
  current: z.string(),
  branches: z.array(
    z.object({
      name: z.string(),
      current: z.boolean(),
      upstream: z.string().optional(),
      ahead: z.number().int().optional(),
      behind: z.number().int().optional(),
    }),
  ),
  tags: z.array(z.string()),
  detached: z.boolean(),
});
export type GitBranchesResult = z.infer<typeof GitBranchesResultSchema>;

export const GitActionParamsSchema = z.object({
  cwd: z.string().optional(),
  paths: z.array(z.string()).optional(),
});
export type GitActionParams = z.infer<typeof GitActionParamsSchema>;

export const GitCommitParamsSchema = z.object({
  cwd: z.string().optional(),
  message: z.string(),
  all: z.boolean().optional(),
});
export type GitCommitParams = z.infer<typeof GitCommitParamsSchema>;

export const GitPushPullParamsSchema = z.object({
  cwd: z.string().optional(),
  remote: z.string().optional(),
  branch: z.string().optional(),
  setUpstream: z.boolean().optional(),
});
export type GitPushPullParams = z.infer<typeof GitPushPullParamsSchema>;

export const GitCheckoutParamsSchema = z.object({
  cwd: z.string().optional(),
  branch: z.string(),
  create: z.boolean().optional(),
});
export type GitCheckoutParams = z.infer<typeof GitCheckoutParamsSchema>;

export const GitGenericResultSchema = z.object({
  ok: z.boolean(),
  output: z.string(),
});
export type GitGenericResult = z.infer<typeof GitGenericResultSchema>;

export const GitCommitMessageResultSchema = z.object({
  message: z.string(),
});
export type GitCommitMessageResult = z.infer<typeof GitCommitMessageResultSchema>;

export const InlineCompletionParamsSchema = z.object({
  prefix: z.string(),
  suffix: z.string(),
  path: z.string(),
  requestId: z.string(),
  cwd: z.string().optional(),
  sessionId: SessionId.optional(),
  maxTokens: z.number().int().optional(),
});
export type InlineCompletionParams = z.infer<typeof InlineCompletionParamsSchema>;

export const InlineCompletionResultSchema = z.object({
  completion: z.string(),
  requestId: z.string(),
  disabledReason: z.string().optional(),
});
export type InlineCompletionResult = z.infer<typeof InlineCompletionResultSchema>;

export const CompletionCancelParamsSchema = z.object({
  requestId: z.string(),
});
export type CompletionCancelParams = z.infer<typeof CompletionCancelParamsSchema>;

export const WorkspaceStatParamsSchema = z.object({
  path: z.string(),
  cwd: z.string().optional(),
});
export type WorkspaceStatParams = z.infer<typeof WorkspaceStatParamsSchema>;

export const WorkspaceStatResultSchema = z.object({
  path: z.string(),
  exists: z.boolean(),
  size: z.number(),
  hash: z.string(),
  modifiedAt: z.number().optional(),
});
export type WorkspaceStatResult = z.infer<typeof WorkspaceStatResultSchema>;

export const WorkspaceWatchParamsSchema = z.object({
  path: z.string().optional(),
  cwd: z.string().optional(),
});
export type WorkspaceWatchParams = z.infer<typeof WorkspaceWatchParamsSchema>;

export const WorkspaceWatchResultSchema = z.object({
  watching: z.boolean(),
  path: z.string(),
});
export type WorkspaceWatchResult = z.infer<typeof WorkspaceWatchResultSchema>;

const WatchChangeKindSchema = z.enum(["rename", "change"]);

export const WorkspaceChangedParamsSchema = z.object({
  path: z.string(),
  kinds: z.array(WatchChangeKindSchema),
  error: z.string().optional(),
});
export type WorkspaceChangedParams = z.infer<typeof WorkspaceChangedParamsSchema>;

export const PromptSendParamsSchema = z.object({
  sessionId: SessionId,
  text: z.string(),
  images: z
    .array(z.object({ mediaType: z.string(), base64: z.string() }))
    .optional(),
  files: z
    .array(
      z.object({
        name: z.string(),
        mediaType: z.string().optional(),
        base64: z.string(),
      }),
    )
    .optional(),
  delivery: PromptDeliverySchema.optional(),
});
export type PromptSendParams = z.infer<typeof PromptSendParamsSchema>;

export const PromptSendResultSchema = z.object({
  delivery: PromptSendDeliveryResultSchema,
});
export type PromptSendResult = z.infer<typeof PromptSendResultSchema>;

export const PromptResumeParamsSchema = z.object({
  sessionId: SessionId,
});
export type PromptResumeParams = z.infer<typeof PromptResumeParamsSchema>;

export const PromptResumeResultSchema = z.object({
  delivery: PromptResumeDeliveryResultSchema,
});
export type PromptResumeResult = z.infer<typeof PromptResumeResultSchema>;

export const PromptFollowupRemoveParamsSchema = z.object({
  sessionId: SessionId,
  id: z.string(),
});
export type PromptFollowupRemoveParams = z.infer<typeof PromptFollowupRemoveParamsSchema>;

export const PromptFollowupUpdateParamsSchema = z.object({
  sessionId: SessionId,
  id: z.string(),
  text: z.string(),
});
export type PromptFollowupUpdateParams = z.infer<typeof PromptFollowupUpdateParamsSchema>;

export const PromptFollowupSendNowParamsSchema = z.object({
  sessionId: SessionId,
  id: z.string(),
});
export type PromptFollowupSendNowParams = z.infer<typeof PromptFollowupSendNowParamsSchema>;

export const PromptCancelParamsSchema = z.object({
  sessionId: SessionId,
});
export type PromptCancelParams = z.infer<typeof PromptCancelParamsSchema>;

export const PermissionRespondParamsSchema = z.object({
  requestId: z.string(),
  decision: z.union([PermissionDecisionSchema, z.literal("abort")]),
  feedback: z.string().optional(),
});
export type PermissionRespondParams = z.infer<typeof PermissionRespondParamsSchema>;

const QuestionAnswersSchema = z.record(
  z.string(),
  z.union([z.string(), z.array(z.string())]),
);

export const QuestionRespondParamsSchema = z.object({
  requestId: z.string(),
  answers: QuestionAnswersSchema,
});
export type QuestionRespondParams = z.infer<typeof QuestionRespondParamsSchema>;

export const SessionForkParamsSchema = z.object({
  sessionId: SessionId,
  atEventIndex: z.number().int().optional(),
});
export type SessionForkParams = z.infer<typeof SessionForkParamsSchema>;

export const SessionBranchParamsSchema = z.object({
  sessionId: SessionId,
  nodeId: z.string().min(1),
});
export type SessionBranchParams = z.infer<typeof SessionBranchParamsSchema>;

export const SessionBranchTreeParamsSchema = z.object({
  sessionId: SessionId,
});
export type SessionBranchTreeParams = z.infer<typeof SessionBranchTreeParamsSchema>;

export const SessionSetModeParamsSchema = z.object({
  sessionId: SessionId,
  mode: AgentModeSchema,
});
export type SessionSetModeParams = z.infer<typeof SessionSetModeParamsSchema>;

export type PermissionRuleScope = z.infer<typeof PermissionRuleScopeSchema>;
export type PermissionRuleEffect = z.infer<typeof PermissionRuleEffectSchema>;

export const PermissionsListParamsSchema = z.object({
  sessionId: SessionId,
  scope: PermissionRuleScopeSchema.optional(),
});
export type PermissionsListParams = z.infer<typeof PermissionsListParamsSchema>;

export const PermissionsListResultSchema = z.object({
  scope: PermissionRuleScopeSchema,
  allow: z.array(z.string()),
  ask: z.array(z.string()),
  deny: z.array(z.string()),
});
export type PermissionsListResult = z.infer<typeof PermissionsListResultSchema>;

export const PermissionsEditParamsSchema = z.object({
  sessionId: SessionId,
  rule: z.string(),
  effect: PermissionRuleEffectSchema,
  scope: PermissionRuleScopeSchema.optional(),
});
export type PermissionsEditParams = z.infer<typeof PermissionsEditParamsSchema>;

export const PermissionsAddResultSchema = z.object({
  path: z.string(),
});
export type PermissionsAddResult = z.infer<typeof PermissionsAddResultSchema>;

export const PermissionsRemoveResultSchema = z.object({
  removed: z.boolean(),
});
export type PermissionsRemoveResult = z.infer<typeof PermissionsRemoveResultSchema>;

export const PermissionRequestParamsSchema = z.object({
  sessionId: SessionId,
  requestId: z.string(),
  toolName: z.string(),
  input: z.unknown(),
  reason: z.string(),
  sandboxExpand: z.object({ path: z.string() }).optional(),
  sandboxEscalation: z.literal(true).optional(),
  preview: z.string().optional(),
  /** Domain-gated network call (web_fetch / web_search): the UI labels the
   * choices "allow once" / "allow <host> this session" / "save to project";
   * the decisions stay allow / always / always-project. */
  networkDomain: z
    .object({
      host: z.string(),
      hosts: z.array(z.string()),
      kind: z.enum(["fetch", "search"]),
      rule: z.string(),
    })
    .optional(),
  // Plugin origin attribution (core PermissionRequest.pluginName) — lets the
  // approval UI say which plugin is asking, not just what.
  pluginName: z.string().optional(),
});
export type PermissionRequestParams = z.infer<typeof PermissionRequestParamsSchema>;

export const QuestionRequestParamsSchema = z.object({
  sessionId: SessionId,
  requestId: z.string(),
  questions: zQuestionSpecs,
});
export type QuestionRequestParams = z.infer<typeof QuestionRequestParamsSchema>;

export const PromptResolvedParamsSchema = z.object({
  sessionId: SessionId,
  requestId: z.string(),
});
export type PromptResolvedParams = z.infer<typeof PromptResolvedParamsSchema>;

export const DiagnosticsRequestParamsSchema = z.object({
  sessionId: SessionId,
  path: z.string().optional(),
});
export type DiagnosticsRequestParams = z.infer<typeof DiagnosticsRequestParamsSchema>;

export const DiagnosticsRequestResultSchema = z.object({
  diagnostics: z.array(zDiagnostic).optional(),
  files: z
    .array(
      z.object({
        path: z.string(),
        diagnostics: z.array(zDiagnostic),
      }),
    )
    .optional(),
  unavailable: z.boolean().optional(),
});
export type DiagnosticsRequestResult = z.infer<typeof DiagnosticsRequestResultSchema>;

export const SandboxStatusWireSchema = z.object({
  mode: z.enum(["off", "workspace-write", "read-only"]),
  unavailable: z.boolean(),
  backend: z.enum(["seatbelt", "bwrap", "landlock", "wsl-bwrap", "none"]),
  enforcement: z.enum(["full", "partial", "unavailable"]),
  missing: z.array(z.string()),
  network: z
    .object({
      mode: z.enum(["off", "full", "proxy"]),
      enforcement: z.enum(["enforced", "best-effort", "unavailable"]).optional(),
      defaulted: z.boolean().optional(),
      allowCount: z.number().int().nonnegative(),
    })
    .optional(),
  reason: z
    .object({
      backend: z.enum(["seatbelt", "bwrap", "landlock", "wsl-bwrap", "none"]),
      platform: z.string(),
      hint: z.string(),
    })
    .optional(),
});
export type SandboxStatusWire = z.infer<typeof SandboxStatusWireSchema>;

export const SessionGetSandboxStatusParamsSchema = z.object({ sessionId: SessionId });
export type SessionGetSandboxStatusParams = z.infer<typeof SessionGetSandboxStatusParamsSchema>;

export const SessionGetSandboxStatusResultSchema = z.object({ sandbox: SandboxStatusWireSchema });
export type SessionGetSandboxStatusResult = z.infer<typeof SessionGetSandboxStatusResultSchema>;

/** Wire-type Zod schemas keyed by their public type name (JSON Schema export). */
export const WIRE_SCHEMA_REGISTRY: Record<string, z.ZodTypeAny> = {
  EventParams: EventParamsSchema,
  UsageParams: UsageParamsSchema,
  SessionEventsSinceParams: SessionEventsSinceParamsSchema,
  SessionEventsSinceResult: SessionEventsSinceResultSchema,
  InitializeParams: InitializeParamsSchema,
  InitializeResult: InitializeResultSchema,
  SystemUpdateCheckResult: SystemUpdateCheckResultSchema,
  SystemUpdateApplyResult: SystemUpdateApplyResultSchema,
  SessionSetModelParams: SessionSetModelParamsSchema,
  SessionSetReasoningEffortParams: SessionSetReasoningEffortParamsSchema,
  ConfigUpsertProviderParams: ConfigUpsertProviderParamsSchema,
  ConfigDeleteProviderParams: ConfigDeleteProviderParamsSchema,
  CopilotAuthSnapshot: CopilotAuthSnapshotSchema,
  CopilotAuthStartParams: CopilotAuthStartParamsSchema,
  ConfigSetActiveParams: ConfigSetActiveParamsSchema,
  SessionNewParams: SessionNewParamsSchema,
  SessionResumeParams: SessionResumeParamsSchema,
  SessionResumeResult: SessionResumeResultSchema,
  SessionHistoryParams: SessionHistoryParamsSchema,
  SessionHistoryResult: SessionHistoryResultSchema,
  SessionInvocationLedgerParams: SessionInvocationLedgerParamsSchema,
  SessionInvocationLedgerResult: SessionInvocationLedgerResultSchema,
  BackgroundSubagentJob: BackgroundSubagentJobSchema,
  SessionSubagentListParams: SessionSubagentListParamsSchema,
  SessionSubagentListResult: SessionSubagentListResultSchema,
  SessionSubagentControlParams: SessionSubagentControlParamsSchema,
  SessionSubagentWaitResult: SessionSubagentWaitResultSchema,
  SessionSubagentInterruptResult: SessionSubagentInterruptResultSchema,
  SessionListResult: SessionListResultSchema,
  WorkspaceListParams: WorkspaceListParamsSchema,
  WorkspaceEntry: WorkspaceEntrySchema,
  WorkspaceListResult: WorkspaceListResultSchema,
  WorkspacePickFolderResult: WorkspacePickFolderResultSchema,
  WorkspaceBrowseParams: WorkspaceBrowseParamsSchema,
  WorkspaceBrowseResult: WorkspaceBrowseResultSchema,
  WorkspaceReadParams: WorkspaceReadParamsSchema,
  WorkspaceReadResult: WorkspaceReadResultSchema,
  WorkspaceSearchParams: WorkspaceSearchParamsSchema,
  WorkspaceSearchResult: WorkspaceSearchResultSchema,
  CommandsListParams: CommandsListParamsSchema,
  CommandInfoRpc: CommandInfoRpcSchema,
  CommandsListResult: CommandsListResultSchema,
  CommandsExpandParams: CommandsExpandParamsSchema,
  CommandsExpandResult: CommandsExpandResultSchema,
  WorkspaceCompleteParams: WorkspaceCompleteParamsSchema,
  CompletionCandidate: CompletionCandidateSchema,
  WorkspaceCompleteResult: WorkspaceCompleteResultSchema,
  WorkspaceResolveParams: WorkspaceResolveParamsSchema,
  WorkspaceResolveResult: WorkspaceResolveResultSchema,
  WorkspaceWriteParams: WorkspaceWriteParamsSchema,
  WorkspaceWriteResult: WorkspaceWriteResultSchema,
  WorkspaceGitStatusResult: WorkspaceGitStatusResultSchema,
  WorkspaceGitDiffParams: WorkspaceGitDiffParamsSchema,
  WorkspaceGitDiffResult: WorkspaceGitDiffResultSchema,
  GitBranchesResult: GitBranchesResultSchema,
  GitActionParams: GitActionParamsSchema,
  GitCommitParams: GitCommitParamsSchema,
  GitPushPullParams: GitPushPullParamsSchema,
  GitCheckoutParams: GitCheckoutParamsSchema,
  GitGenericResult: GitGenericResultSchema,
  GitCommitMessageResult: GitCommitMessageResultSchema,
  InlineCompletionParams: InlineCompletionParamsSchema,
  InlineCompletionResult: InlineCompletionResultSchema,
  CompletionCancelParams: CompletionCancelParamsSchema,
  WorkspaceStatParams: WorkspaceStatParamsSchema,
  WorkspaceStatResult: WorkspaceStatResultSchema,
  WorkspaceWatchParams: WorkspaceWatchParamsSchema,
  WorkspaceWatchResult: WorkspaceWatchResultSchema,
  WorkspaceChangedParams: WorkspaceChangedParamsSchema,
  PromptSendParams: PromptSendParamsSchema,
  PromptSendResult: PromptSendResultSchema,
  PromptResumeParams: PromptResumeParamsSchema,
  PromptResumeResult: PromptResumeResultSchema,
  PromptFollowupRemoveParams: PromptFollowupRemoveParamsSchema,
  PromptFollowupUpdateParams: PromptFollowupUpdateParamsSchema,
  PromptFollowupSendNowParams: PromptFollowupSendNowParamsSchema,
  PromptCancelParams: PromptCancelParamsSchema,
  PermissionRespondParams: PermissionRespondParamsSchema,
  QuestionRespondParams: QuestionRespondParamsSchema,
  SessionForkParams: SessionForkParamsSchema,
  SessionSetModeParams: SessionSetModeParamsSchema,
  PermissionsListParams: PermissionsListParamsSchema,
  PermissionsListResult: PermissionsListResultSchema,
  PermissionsEditParams: PermissionsEditParamsSchema,
  PermissionsAddResult: PermissionsAddResultSchema,
  PermissionsRemoveResult: PermissionsRemoveResultSchema,
  PermissionRequestParams: PermissionRequestParamsSchema,
  QuestionRequestParams: QuestionRequestParamsSchema,
  PromptResolvedParams: PromptResolvedParamsSchema,
  DiagnosticsRequestParams: DiagnosticsRequestParamsSchema,
  DiagnosticsRequestResult: DiagnosticsRequestResultSchema,
  SandboxStatusWire: SandboxStatusWireSchema,
  SessionGetSandboxStatusParams: SessionGetSandboxStatusParamsSchema,
  SessionGetSandboxStatusResult: SessionGetSandboxStatusResultSchema,
};

/** RPC method → params schema for server-side trust-boundary validation.
 * Handlers are typed at compile time only; the server checks incoming params
 * against these before dispatch (methods not listed still get the sessionId
 * file-name invariant enforced, see registerServer). Notification / outbound
 * params are omitted. */
export const METHOD_PARAM_SCHEMAS: Record<string, z.ZodTypeAny> = {
  initialize: InitializeParamsSchema,
  "session/new": SessionNewParamsSchema,
  "session/resume": SessionResumeParamsSchema,
  "session/history": SessionHistoryParamsSchema,
  "session/invocationLedger": SessionInvocationLedgerParamsSchema,
  "session/subagents/list": SessionSubagentListParamsSchema,
  "session/subagents/wait": SessionSubagentControlParamsSchema,
  "session/subagents/interrupt": SessionSubagentControlParamsSchema,
  "session/fork": SessionForkParamsSchema,
  "session/branch": SessionBranchParamsSchema,
  "session/branchTree": SessionBranchTreeParamsSchema,
  "session/setMode": SessionSetModeParamsSchema,
  "session/setModel": SessionSetModelParamsSchema,
  "session/setReasoningEffort": SessionSetReasoningEffortParamsSchema,
  "session/getSandboxStatus": SessionGetSandboxStatusParamsSchema,
  "permissions/list": PermissionsListParamsSchema,
  "permissions/add": PermissionsEditParamsSchema,
  "permissions/remove": PermissionsEditParamsSchema,
  "config/upsertProvider": ConfigUpsertProviderParamsSchema,
  "config/setActive": ConfigSetActiveParamsSchema,
  "completion/inline": InlineCompletionParamsSchema,
  "prompt/send": PromptSendParamsSchema,
  "prompt/resume": PromptResumeParamsSchema,
  "prompt/followup/remove": PromptFollowupRemoveParamsSchema,
  "prompt/followup/update": PromptFollowupUpdateParamsSchema,
  "prompt/followup/sendNow": PromptFollowupSendNowParamsSchema,
  "prompt/cancel": PromptCancelParamsSchema,
};