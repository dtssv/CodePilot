/**
 * Session-domain wire schemas (lifecycle, events, prompts, permissions, questions).
 * Split from wireSchemas.ts.
 */

import { z } from "zod";
import {
  AgentModeSchema,
  PermissionDecisionSchema,
  PermissionModeSchema,
  PermissionRuleEffectSchema,
  PermissionRuleScopeSchema,
  PromptDeliverySchema,
  PromptResumeDeliveryResultSchema,
  PromptSendDeliveryResultSchema,
  PolicyProvenanceSchema,
  ReasoningEffortSchema,
  ServerChannelSchema,
  SessionId,
  zEvent,
  zQuestionSpecs,
  zRichSessionSummary,
  zToolInvocationLedgerEntry,
  zUsageInfo,
} from "./wireSchemaPrims.js";
import { BackgroundSubagentJobSchema } from "./wireSchemaSystem.js";
import { SandboxStatusWireSchema } from "./wireSchemaWorkspace.js";

export const EventParamsSchema = z.object({
  sessionId: SessionId,
  event: zEvent,
  // Monotonic per-session cursor assigned at the server relay. Absent only
  // from servers predating the cursor — clients must treat a missing seq as
  // "cursor unknown" and fall back to full history on reconnect.
  seq: z.number().int().positive().optional(),
  // Live-registration identity. A reconnecting client presents this with seq;
  // a mismatch means the previous instance is gone and the client must snapshot.
  instanceId: z.string().min(1).optional(),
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
  instanceId: z.string().min(1).optional(),
});

export type SessionEventsSinceParams = z.infer<typeof SessionEventsSinceParamsSchema>;

export const SessionEventsSinceResultSchema = z.object({
  events: z.array(z.object({ seq: z.number().int().positive(), event: zEvent })),
  currentSeq: z.number().int().nonnegative(),
  reset: z.boolean(),
  instanceId: z.string(),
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

export type SessionSetReasoningEffortParams = z.infer<typeof SessionSetReasoningEffortParamsSchema>;

export const SessionNewParamsSchema = z.object({
  cwd: z.string().optional(),
  model: z.string().optional(),
  systemPromptExtra: z.string().optional(),
  agentMode: AgentModeSchema.optional(),
});

export type SessionNewParams = z.infer<typeof SessionNewParamsSchema>;

/** Newest-page size for resume and history backfill. The first paint only
 * needs a recent window; older events arrive through `session/history`. */
export const DEFAULT_RESUME_HISTORY_LIMIT = 80;

export const SessionResumeParamsSchema = z.object({
  sessionId: SessionId,
  readOnly: z.boolean().optional(),
  historyLimit: z.number().int().optional(),
});

export type SessionResumeParams = z.infer<typeof SessionResumeParamsSchema>;

export const SessionNewResultSchema = z.object({
  sessionId: SessionId,
  instanceId: z.string().min(1),
  currentSeq: z.number().int().nonnegative(),
});

export type SessionNewResult = z.infer<typeof SessionNewResultSchema>;

export const SessionResumeResultSchema = z.object({
  sessionId: SessionId,
  events: z.array(zEvent),
  instanceId: z.string().optional(),
  currentSeq: z.number().int().nonnegative().optional(),
  readOnly: z.boolean().optional(),
  historyTruncated: z.boolean().optional(),
  historyBefore: z.number().int().optional(),
  usageTotal: zUsageInfo.optional(),
  // Authoritative whole-session touched-files ledger, computed server-side at
  // resume where the full event list is already in memory. The replay tail is
  // a slice — rows-derived file lists miss everything older than it until the
  // user scrolls, which read as "earlier changes vanished after a restart".
  filesTouched: z
    .array(
      z.object({
        path: z.string(),
        kind: z.enum(["written", "edited"]),
        edits: z.number().int(),
        added: z.number(),
        removed: z.number(),
        lastAt: z.number(),
        wholeFile: z.boolean().optional(),
      }),
    )
    .optional(),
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

export const SessionMediaParamsSchema = z.object({
  sessionId: SessionId,
  mediaId: z.string().min(1).max(64),
});

export type SessionMediaParams = z.infer<typeof SessionMediaParamsSchema>;

export const SessionMediaResultSchema = z.object({
  mediaType: z.string(),
  base64: z.string(),
});

export type SessionMediaResult = z.infer<typeof SessionMediaResultSchema>;

export const SessionInvocationLedgerParamsSchema = z.object({
  sessionId: SessionId,
});

export type SessionInvocationLedgerParams = z.infer<typeof SessionInvocationLedgerParamsSchema>;

export const SessionInvocationLedgerResultSchema = z.object({
  entries: z.array(zToolInvocationLedgerEntry),
});

export type SessionInvocationLedgerResult = z.infer<typeof SessionInvocationLedgerResultSchema>;

export const SessionSubagentListParamsSchema = z.object({
  sessionId: SessionId,
});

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

export const SessionListParamsSchema = z
  .object({
    cwd: z.string().optional(),
    limit: z.number().int().positive().optional(),
    cursor: z.string().optional(),
  })
  .strict()
  .optional();

export type SessionListParams = z.infer<typeof SessionListParamsSchema>;

export const SessionSearchParamsSchema = z
  .object({
    query: z.string(),
    cwd: z.string().optional(),
    limit: z.number().int().positive().optional(),
    cursor: z.string().optional(),
  })
  .strict();

export type SessionSearchParams = z.infer<typeof SessionSearchParamsSchema>;

export const SessionListResultSchema = z.object({
  sessions: z.array(zRichSessionSummary),
  nextCursor: z.string().optional(),
});

export type SessionListResult = z.infer<typeof SessionListResultSchema>;

export const PromptSendParamsSchema = z.object({
  sessionId: SessionId,
  text: z.string(),
  images: z.array(z.object({ mediaType: z.string(), base64: z.string() })).optional(),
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
  displayAs: z.string().optional(),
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

const QuestionAnswersSchema = z.record(z.string(), z.union([z.string(), z.array(z.string())]));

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
  /** Session scope only: escalation-scoped grants (unsandboxed command
   * patterns approved this session, never persisted). */
  escalation: z.array(z.string()).optional(),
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

export const PermissionProfileWireSchema = z.object({
  permissionMode: PermissionModeSchema,
  sandboxMode: z.enum(["off", "workspace-write", "read-only"]),
  backend: z.enum(["seatbelt", "bwrap", "landlock", "wsl-bwrap", "win32-acl", "win32-jobobject", "none"]),
  enforcement: z.enum(["full", "partial", "unavailable"]),
  missing: z.array(
    z.enum([
      "os-sandbox",
      "network-namespace",
      "network-proxy-os-enforcement",
      "filesystem-write",
      "filesystem-write-unverified",
      "sensitive-read-floor-unverified",
    ]),
  ),
  network: z.object({
    mode: z.enum(["off", "full", "proxy"]),
    allowCount: z.number().int().nonnegative(),
    enforcement: z.enum(["enforced", "best-effort", "unavailable"]).optional(),
    defaulted: z.boolean().optional(),
  }),
  filesystem: z.object({
    strictReadModel: z.boolean(),
    writableRootCount: z.number().int().nonnegative(),
    readableRootCount: z.number().int().nonnegative(),
    protectedSubpathCount: z.number().int().nonnegative(),
  }),
  classifierActive: z.boolean(),
  ignoringPersistedAllows: z.boolean(),
  summary: z.array(z.string()),
  warnings: z.array(z.string()),
});

export type PermissionProfileWire = z.infer<typeof PermissionProfileWireSchema>;

export const SandboxEscalationScopeSchema = z.object({
  denialKind: z.enum(["network", "read", "write", "other"]),
  target: z.string().optional(),
  network: z.boolean().optional(),
  hosts: z.array(z.string()).optional(),
  read: z.boolean().optional(),
  paths: z.array(z.string()).optional(),
  fullHostAccess: z.boolean().optional(),
});

export type SandboxEscalationScope = z.infer<typeof SandboxEscalationScopeSchema>;

export const PermissionRequestParamsSchema = z.object({
  sessionId: SessionId,
  requestId: z.string(),
  toolName: z.string(),
  input: z.unknown(),
  reason: z.string(),
  sandboxExpand: z.object({ path: z.string() }).optional(),
  sandboxEscalation: z.literal(true).optional(),
  /** Concrete fence the escalation retry widens (network hosts / host reads /
   * write paths), carried so remote clients render the real scope. */
  sandboxEscalationScope: SandboxEscalationScopeSchema.optional(),
  preview: z.string().optional(),
  /** Domain-gated network call (web_fetch / web_search): the UI labels the
   * choices "allow once" / "allow <host> this session" / "save to project";
   * the decisions stay allow / always / always-project / always-user. */
  networkDomain: z
    .object({
      host: z.string(),
      hosts: z.array(z.string()),
      kind: z.enum(["fetch", "search", "bash"]),
      rule: z.string(),
    })
    .optional(),
  // Plugin origin attribution (core PermissionRequest.pluginName) — lets the
  // approval UI say which plugin is asking, not just what.
  pluginName: z.string().optional(),
  provenance: PolicyProvenanceSchema.optional(),
  /** Server-computed "always" grant shape — exactly the rules the grant
   * records. ABSENT means no always-grant can settle this ask and the buttons
   * must not render (hard floor, invisible-payload execution). */
  alwaysProposal: z
    .object({
      rules: z.array(z.string()),
      exact: z.boolean().optional(),
      triggers: z.array(z.string()).optional(),
      why: z.string().optional(),
    })
    .optional(),
  /** Decision-time shared permission/sandbox explanation for approval UI. */
  profile: PermissionProfileWireSchema.optional(),
});

export type PermissionRequestParams = z.infer<typeof PermissionRequestParamsSchema>;

export const QuestionRequestParamsSchema = z.object({
  sessionId: SessionId,
  requestId: z.string(),
  questions: zQuestionSpecs,
  source: z
    .object({
      kind: z.literal("mcp"),
      server: z.string(),
    })
    .optional(),
});

export type QuestionRequestParams = z.infer<typeof QuestionRequestParamsSchema>;

export const PromptResolvedParamsSchema = z.object({
  sessionId: SessionId,
  requestId: z.string(),
});

export type PromptResolvedParams = z.infer<typeof PromptResolvedParamsSchema>;

export const SessionGetPermissionProfileParamsSchema = z.object({
  sessionId: SessionId,
});

export type SessionGetPermissionProfileParams = z.infer<typeof SessionGetPermissionProfileParamsSchema>;

export const SessionGetPermissionProfileResultSchema = z.object({
  profile: PermissionProfileWireSchema,
});

export type SessionGetPermissionProfileResult = z.infer<typeof SessionGetPermissionProfileResultSchema>;

export const SessionGetEnvironmentParamsSchema = z.object({
  sessionId: SessionId,
});

export type SessionGetEnvironmentParams = z.infer<typeof SessionGetEnvironmentParamsSchema>;

/** Server-computed session environment composite: the one answer clients
 * render in their session header. Search backend projection is display-safe
 * by construction — `keyed` is a boolean, credential material never crosses. */
export const SessionGetEnvironmentResultSchema = z.object({
  model: z.string(),
  providerId: z.string().optional(),
  provider: z.string().optional(),
  search: z.object({
    backend: z.string(),
    mode: z.enum(["auto", "explicit"]),
    keyed: z.boolean(),
    engineId: z.string().optional(),
  }),
  profile: PermissionProfileWireSchema,
});

export type SessionGetEnvironmentResult = z.infer<typeof SessionGetEnvironmentResultSchema>;

export const SessionGetSandboxStatusParamsSchema = z.object({
  sessionId: SessionId,
});

export type SessionGetSandboxStatusParams = z.infer<typeof SessionGetSandboxStatusParamsSchema>;

export const SessionGetSandboxStatusResultSchema = z.object({
  sandbox: SandboxStatusWireSchema,
});

export type SessionGetSandboxStatusResult = z.infer<typeof SessionGetSandboxStatusResultSchema>;
