/**
 * Session-domain RPC method registrations. Split from server.ts registerServer
 * — the composer calls this with the shared peer/context.
 */

import {
  type BranchNodeSummary,
  type BudgetReport,
  type CacheWasteReport,
  gcProjectArtifacts,
  normalizeCwd,
  type PermissionMode,
  type PermissionPresetName,
  type ReasoningEffort,
  type SessionContextReport,
  type SessionUsageSummary,
} from "@codepilot/core";
import { ErrorCode, Peer, RpcError } from "../rpc.js";
import { assertInitialized, grantAllowedCwds, requireSession, type ServerContext } from "./context.js";
import { type BrowserHostAttachParams, type BrowserHostEventParams, handleBrowserHostAttach, handleBrowserHostEvent } from "./handlers/browserHost.js";
import { handleCompletionCancel, handleInlineCompletion } from "./handlers/completion.js";
import {
  handlePermissionExplain,
  handlePromptCancel,
  handlePromptFollowupRemove,
  handlePromptFollowupSendNow,
  handlePromptFollowupUpdate,
  handlePromptResume,
  handlePromptSend,
} from "./handlers/prompt.js";
import {
  handlePermissionRespond,
  handlePermissionsAdd,
  handlePermissionsList,
  handlePermissionsRemove,
  handleQuestionRespond,
  handleSessionAbortUserBash,
  handleSessionArchive,
  handleSessionBranch,
  handleSessionBranchFrom,
  handleSessionBranchNodes,
  handleSessionBranchTree,
  handleSessionBrowserDirect,
  handleSessionCommandGrants,
  handleSessionDelete,
  handleSessionDescribeAgents,
  handleSessionDescribeHooks,
  handleSessionDescribeSkills,
  handleSessionExport,
  handleSessionFork,
  handleSessionForkPoints,
  handleSessionGetBudgetReport,
  handleSessionGetCacheWaste,
  handleSessionGetEndpoint,
  handleSessionGetEnvironment,
  handleSessionGetPermissionProfile,
  handleSessionGetSandboxStatus,
  handleSessionGetUsage,
  handleSessionGoal,
  handleSessionHistory,
  handleSessionInvocationLedger,
  handleSessionList,
  handleSessionMedia,
  handleSessionNew,
  handleSessionPin,
  handleSessionPluginUiEvent,
  handleSessionPluginUiState,
  handleSessionProjectTrust,
  handleSessionRedo,
  handleSessionReload,
  handleSessionRename,
  handleSessionResume,
  handleSessionSearch,
  handleSessionSetLabel,
  handleSessionSetMode,
  handleSessionSetModel,
  handleSessionSetPermissionMode,
  handleSessionSetPreset,
  handleSessionSetProjectTrust,
  handleSessionSetReasoningEffort,
  handleSessionShare,
  handleSessionSubagentInterrupt,
  handleSessionSubagentList,
  handleSessionSubagentWait,
  handleSessionUndo,
  handleSessionUserBash,
  liveSessionOrThrow,
} from "./handlers/session.js";
import { assertLiveSessionInGrantScope } from "./handlers/sessionHandlerShared.js";
import { handleCommandsExpand, handleCommandsList } from "./handlers/workspace.js";
import { eventsSince, liveSessions } from "./liveSessions.js";
import { type SandboxStatusWire } from "./sandboxWire.js";
import { registerMethod } from "./typedRegister.js";
import {
  type CommandsExpandParams,
  type CommandsExpandResult,
  type CommandsListParams,
  type CommandsListResult,
  type CompletionCancelParams,
  type InlineCompletionParams,
  type InlineCompletionResult,
  type PermissionRespondParams,
  type PermissionsAddResult,
  type PermissionsEditParams,
  type PermissionsListParams,
  type PermissionsListResult,
  type PermissionsRemoveResult,
  type PromptCancelParams,
  type PromptFollowupRemoveParams,
  type PromptFollowupSendNowParams,
  type PromptFollowupUpdateParams,
  type PromptResumeParams,
  type PromptResumeResult,
  type PromptSendParams,
  type PromptSendResult,
  type QuestionRespondParams,
  type SessionBranchParams,
  type SessionBranchTreeParams,
  type SessionEventsSinceParams,
  type SessionEventsSinceResult,
  type SessionForkParams,
  type SessionGetEndpointWireResult,
  type SessionGetEnvironmentResult,
  type SessionGetPermissionProfileResult,
  type SessionHistoryParams,
  type SessionHistoryResult,
  type SessionInvocationLedgerParams,
  type SessionInvocationLedgerResult,
  type SessionListParams,
  type SessionListResult,
  type SessionMediaParams,
  type SessionMediaResult,
  type SessionNewParams,
  type SessionResumeParams,
  type SessionResumeResult,
  type SessionSearchParams,
  type SessionSetModelParams,
  type SessionSetModeParams,
  type SessionSetReasoningEffortParams,
  type SessionSubagentControlParams,
  type SessionSubagentInterruptResult,
  type SessionSubagentListParams,
  type SessionSubagentListResult,
  type SessionSubagentWaitResult,
} from "./wireTypes.js";

export function registerSessionMethods(peer: Peer, ctx: ServerContext): void {
  registerSessionCoreMethods(peer, ctx);
  registerSessionCompactionMethods(peer, ctx);
  registerSessionCommandMethods(peer, ctx);
  registerSessionMutationMethods(peer, ctx);
  registerSessionPromptMethods(peer, ctx);
}

function registerSessionCoreMethods(peer: Peer, ctx: ServerContext): void {
  registerMethod<SessionNewParams, { sessionId: string; instanceId: string; currentSeq: number }>(peer, "session/new", (p) => handleSessionNew(ctx, p));

  registerMethod<SessionSetModeParams, Record<string, never>>(peer, "session/modes/set", (p) => handleSessionSetMode(ctx, p));

  registerMethod<PermissionsListParams, PermissionsListResult>(peer, "permissions/list", (p) => handlePermissionsList(ctx, p));

  registerMethod<PermissionsEditParams, PermissionsAddResult>(peer, "permissions/add", (p) => handlePermissionsAdd(ctx, p));

  registerMethod<PermissionsEditParams, PermissionsRemoveResult>(peer, "permissions/remove", (p) => handlePermissionsRemove(ctx, p));

  registerMethod<
    SessionSetModelParams,
    {
      model: string;
      providerId?: string | undefined;
      reasoningEffort?: ReasoningEffort | undefined;
    }
  >(peer, "session/models/set", (p) => handleSessionSetModel(ctx, p));

  registerMethod<SessionSetReasoningEffortParams, { reasoningEffort?: ReasoningEffort | undefined }>(peer, "session/models/setReasoningEffort", (p) =>
    handleSessionSetReasoningEffort(ctx, p),
  );

  registerMethod<{ sessionId: string }, SessionGetEndpointWireResult>(peer, "session/models/getEndpoint", (p) => handleSessionGetEndpoint(ctx, p));

  registerMethod<{ sessionId: string }, CacheWasteReport>(peer, "session/introspection/cacheWaste", (p) => handleSessionGetCacheWaste(ctx, p));

  registerMethod<{ sessionId: string }, BudgetReport>(peer, "session/introspection/budgetReport", (p) => handleSessionGetBudgetReport(ctx, p));

  registerMethod<{ sessionId: string }, SessionUsageSummary>(peer, "session/introspection/usage", (p) => handleSessionGetUsage(ctx, p));

  registerMethod<SessionResumeParams, SessionResumeResult>(peer, "session/resume", (p) => handleSessionResume(ctx, p));

  registerMethod<SessionHistoryParams, SessionHistoryResult>(peer, "session/history", (p) => handleSessionHistory(ctx, p));

  registerMethod<SessionMediaParams, SessionMediaResult>(peer, "session/media", (p) => handleSessionMedia(ctx, p));

  registerMethod<SessionEventsSinceParams, SessionEventsSinceResult>(peer, "session/eventsSince", (p) => {
    assertInitialized(ctx);
    if (!p?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
    assertLiveSessionInGrantScope(ctx, p.sessionId);
    return eventsSince(p.sessionId, p.sinceSeq ?? 0, p.instanceId);
  });

  registerMethod<SessionInvocationLedgerParams, SessionInvocationLedgerResult>(peer, "session/introspection/invocationLedger", (p) =>
    handleSessionInvocationLedger(ctx, p),
  );

  registerMethod<SessionSubagentListParams, SessionSubagentListResult>(peer, "session/subagents/list", (p) => handleSessionSubagentList(ctx, p));

  registerMethod<SessionSubagentControlParams, SessionSubagentWaitResult>(peer, "session/subagents/wait", (p) => handleSessionSubagentWait(ctx, p));

  registerMethod<SessionSubagentControlParams, SessionSubagentInterruptResult>(peer, "session/subagents/interrupt", (p) =>
    handleSessionSubagentInterrupt(ctx, p),
  );

  // Cross-session attention: which LIVE sessions sit on an unanswered
  // permission/question prompt. Polled by clients — a badge on the session
  // list is how a user in session B ever learns session A is blocked on them.
  registerMethod<Record<string, never>, { waiting: { sessionId: string; kinds: ("permission" | "question")[] }[] }>(peer, "session/waiting", () => {
    const waiting: {
      sessionId: string;
      kinds: ("permission" | "question")[];
    }[] = [];
    const allowed = ctx.remoteGrant ? grantAllowedCwds(ctx.remoteGrant) : null;
    const boundSessionId = ctx.remoteGrant?.sessionId;
    for (const [sessionId, live] of liveSessions) {
      if (boundSessionId && sessionId !== boundSessionId) continue;
      if (allowed && !allowed.has(normalizeCwd(live.session.cwd))) continue;
      const kinds = [...new Set([...live.prompts.values()].map((p) => p.kind))];
      if (kinds.length > 0) waiting.push({ sessionId, kinds });
    }
    return Promise.resolve({ waiting });
  });

  registerMethod<SessionListParams, SessionListResult>(peer, "session/list", (p) => handleSessionList(ctx, p));

  registerMethod<SessionSearchParams, SessionListResult>(peer, "session/search", (p) => handleSessionSearch(ctx, p));

  registerMethod<{ sessionId: string; pinned: boolean }, { ok: true }>(peer, "session/pin", (p) => handleSessionPin(ctx, p));

  registerMethod<{ sessionId: string }, { frames: Array<{ plugin: string; panelId: string; frame: unknown }> }>(peer, "session/pluginUiState", (p) =>
    handleSessionPluginUiState(ctx, p),
  );

  registerMethod<{ sessionId: string; plugin: string; panelId: string; event: unknown }, { ok: true; refusal?: string | undefined }>(
    peer,
    "session/pluginUiEvent",
    (p) => handleSessionPluginUiEvent(ctx, p),
  );

  registerMethod<{ sessionId: string; archived: boolean }, { ok: true }>(peer, "session/archive", (p) => handleSessionArchive(ctx, p));

  registerMethod<{ sessionId: string; name: string }, { ok: true }>(peer, "session/rename", (p) => handleSessionRename(ctx, p));

  registerMethod<{ sessionId: string }, { ok: true }>(peer, "session/delete", (p) => handleSessionDelete(ctx, p));
}

function registerSessionCompactionMethods(peer: Peer, ctx: ServerContext): void {
  const compactionCompact = async (p: { sessionId: string; focus?: string | undefined }): Promise<{ ok: true }> => {
    assertInitialized(ctx);
    if (!p?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
    await requireSession(ctx, p.sessionId).compaction.compact(p.focus);
    return { ok: true };
  };
  registerMethod<{ sessionId: string; focus?: string | undefined }, { ok: true }>(peer, "session/compaction/compact", compactionCompact);

  registerMethod<
    { sessionId: string; dryRun?: boolean | undefined },
    {
      removed: number;
      bytesReclaimed: number;
      scanned: number;
      referenced: number;
    }
  >(peer, "session/gc-artifacts", async (p) => {
    assertInitialized(ctx);
    if (!p?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
    // GC is per-project (the artifact store is shared across a project's
    // sessions), so resolve the session's cwd and sweep that project's store.
    const cwd = requireSession(ctx, p.sessionId).getCwd();
    const res = await gcProjectArtifacts(cwd, { dryRun: p.dryRun === true });
    return {
      removed: res.removed.length,
      bytesReclaimed: res.bytesReclaimed,
      scanned: res.scanned,
      referenced: res.referenced,
    };
  });

  const compactionClear = async (p: { sessionId: string; reason?: string | undefined }) => {
    assertInitialized(ctx);
    if (!p?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
    const cleared = await requireSession(ctx, p.sessionId).compaction.clearWorkingContext(p.reason);
    return { cleared };
  };
  registerMethod<{ sessionId: string; reason?: string | undefined }, { cleared: boolean }>(peer, "session/compaction/clear", compactionClear);

  const compactionPinMessage = async (p: { sessionId: string; messageId: string; pinned?: boolean | undefined }) => {
    assertInitialized(ctx);
    if (!p?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
    if (!p?.messageId) throw new RpcError(ErrorCode.InvalidParams, "messageId required");
    const compaction = requireSession(ctx, p.sessionId).compaction;
    const ok = await compaction.pinMessage(p.messageId, p.pinned !== false);
    return { ok, pinned: compaction.pinnedMessageIds() };
  };
  registerMethod<{ sessionId: string; messageId: string; pinned?: boolean | undefined }, { ok: boolean; pinned: string[] }>(
    peer,
    "session/compaction/pinMessage",
    compactionPinMessage,
  );

  const compactionReport = async (p: { sessionId: string }): Promise<SessionContextReport> => {
    assertInitialized(ctx);
    if (!p?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
    return requireSession(ctx, p.sessionId).compaction.contextReport();
  };
  registerMethod<{ sessionId: string }, SessionContextReport>(peer, "session/compaction/report", compactionReport);

  const compactionCountPrecise = (p: { sessionId: string }) => {
    assertInitialized(ctx);
    if (!p?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
    return requireSession(ctx, p.sessionId).compaction.preciseContextCount();
  };
  registerMethod<{ sessionId: string }, { inputTokens: number } | null>(peer, "session/compaction/countPrecise", compactionCountPrecise);
}

function registerSessionCommandMethods(peer: Peer, ctx: ServerContext): void {
  registerMethod<CommandsListParams, CommandsListResult>(peer, "commands/list", (p) => handleCommandsList(ctx, p));

  registerMethod<CommandsExpandParams, CommandsExpandResult>(peer, "commands/expand", (p) => handleCommandsExpand(ctx, p));

  registerMethod<InlineCompletionParams, InlineCompletionResult>(peer, "completion/inline", (p) => handleInlineCompletion(ctx, p));

  peer.onNotification<CompletionCancelParams>("completion/cancel", (p) => handleCompletionCancel(ctx, p));

  registerMethod<BrowserHostAttachParams, Record<string, never>>(peer, "browserHost/attach", (p) => handleBrowserHostAttach(ctx, p));
  peer.onNotification<BrowserHostEventParams>("browserHost/event", (p) => handleBrowserHostEvent(ctx, p));

  registerMethod<
    {
      sessionId: string;
      command: string;
      excludeFromContext?: boolean | undefined;
    },
    { ok: true }
  >(peer, "session/user-bash", (p) => handleSessionUserBash(ctx, p));

  registerMethod<{ sessionId: string; line: string }, { ok: true }>(peer, "session/browser-direct", (p) => handleSessionBrowserDirect(ctx, p));
}

function registerSessionMutationMethods(peer: Peer, ctx: ServerContext): void {
  registerMethod<{ sessionId: string }, { nodes: BranchNodeSummary[]; leafId?: string | undefined }>(peer, "session/branch-nodes", (p) =>
    handleSessionBranchNodes(ctx, p),
  );

  registerMethod<{ sessionId: string; nodeId: string }, { ok: true }>(peer, "session/branch-from", (p) => handleSessionBranchFrom(ctx, p));

  registerMethod<{ sessionId: string; nodeId: string; label?: string | undefined }, { ok: true }>(peer, "session/set-label", (p) =>
    handleSessionSetLabel(ctx, p),
  );

  registerMethod<{ sessionId: string }, { trusted: boolean; undecided: boolean; resourcesPresent: boolean }>(peer, "session/project-trust", (p) =>
    handleSessionProjectTrust(ctx, p),
  );

  registerMethod<{ sessionId: string; trusted: boolean }, { ok: true }>(peer, "session/set-project-trust", (p) => handleSessionSetProjectTrust(ctx, p));

  registerMethod<{ sessionId: string }, { killed: number }>(peer, "session/abort-user-bash", (p) => handleSessionAbortUserBash(ctx, p));

  registerMethod<{ sessionId: string }, unknown>(peer, "session/lifecycle/reload", (p) => handleSessionReload(ctx, p));

  registerMethod<{ sessionId: string }, { restored: string[]; deleted: string[]; label: string }>(peer, "session/history/undo", (p) =>
    handleSessionUndo(ctx, p),
  );

  registerMethod<{ sessionId: string }, { restored: string[]; deleted: string[]; label: string }>(peer, "session/history/redo", (p) =>
    handleSessionRedo(ctx, p),
  );

  registerMethod<{ sessionId: string; mode: PermissionMode }, { mode: PermissionMode }>(peer, "session/permissions/setMode", (p) =>
    handleSessionSetPermissionMode(ctx, p),
  );

  registerMethod<
    {
      sessionId: string;
      preset: import("@codepilot/core").PermissionPresetName;
    },
    {
      preset: PermissionPresetName;
      permissionMode: PermissionMode;
      sandbox: SandboxStatusWire;
    }
  >(peer, "session/permissions/setPreset", (p) => handleSessionSetPreset(ctx, p));

  registerMethod<{ sessionId: string }, SessionGetPermissionProfileResult>(peer, "session/permissions/profile", (p) =>
    handleSessionGetPermissionProfile(ctx, p),
  );

  registerMethod<{ sessionId: string }, { sandbox: SandboxStatusWire }>(peer, "session/sandbox/status", (p) => handleSessionGetSandboxStatus(ctx, p));

  registerMethod<{ sessionId: string }, SessionGetEnvironmentResult>(peer, "session/environment", (p) => handleSessionGetEnvironment(ctx, p));

  registerMethod<
    {
      sessionId: string;
      format?: "markdown" | "jsonl" | "invocations" | "html" | undefined;
    },
    {
      format: "markdown" | "jsonl" | "invocations" | "html";
      body: string;
      suggestedName: string;
    }
  >(peer, "session/export", (p) => handleSessionExport(ctx, p));

  registerMethod<{ sessionId: string; objective: string; maxRounds?: number | undefined }, { accepted: true; running: boolean }>(peer, "session/goal", (p) =>
    handleSessionGoal(ctx, p),
  );

  registerMethod<{ sessionId: string }, { text: string }>(peer, "session/introspection/describeHooks", (p) => handleSessionDescribeHooks(ctx, p));

  registerMethod<{ sessionId?: string | undefined; cwd?: string | undefined }, { text: string }>(peer, "session/introspection/describeAgents", (p) =>
    handleSessionDescribeAgents(ctx, p),
  );

  registerMethod<{ sessionId?: string | undefined; cwd?: string | undefined }, { text: string }>(peer, "session/introspection/describeSkills", (p) =>
    handleSessionDescribeSkills(ctx, p),
  );

  registerMethod<{ sessionId?: string | undefined; cwd?: string | undefined }, { grants: Array<{ name: string; allowedTools: string[] }> }>(
    peer,
    "session/introspection/commandGrants",
    (p) => handleSessionCommandGrants(ctx, p),
  );

  registerMethod<{ sessionId: string }, { ok: true; gistUrl: string; gistId: string } | { ok: false; reason: string; detail: string }>(
    peer,
    "session/share",
    (p) => handleSessionShare(ctx, p),
  );

  registerMethod<{ sessionId: string }, Array<{ messageId: string; text: string; ts?: number | undefined }>>(peer, "session/history/rewindTargets", (p) =>
    liveSessionOrThrow(ctx, p.sessionId).history.rewindTargets(),
  );
}

function registerSessionPromptMethods(peer: Peer, ctx: ServerContext): void {
  registerMethod<
    {
      sessionId: string;
      messageId?: string | undefined;
      files?: boolean | undefined;
    },
    {
      messageId: string;
      text: string;
      turns: number;
      restored: string[];
      deleted: string[];
    }
  >(peer, "session/history/rewind", (p) => liveSessionOrThrow(ctx, p.sessionId).history.rewindConversation(p.messageId, { files: p.files }));

  registerMethod<
    {
      sessionId: string;
      target: string;
      replacement: string | null;
      reason?: string | undefined;
    },
    { target: string; kind: "message" | "tool_result" }
  >(peer, "session/history/editContext", (p) => liveSessionOrThrow(ctx, p.sessionId).history.editContext(p.target, p.replacement, { reason: p.reason }));

  registerMethod<PromptSendParams, PromptSendResult>(peer, "prompt/send", (p) => handlePromptSend(ctx, p));

  registerMethod<PromptResumeParams, PromptResumeResult>(peer, "prompt/resume", (p) => handlePromptResume(ctx, p));

  registerMethod<PromptFollowupRemoveParams, Record<string, never>>(peer, "prompt/followup/remove", (p) => handlePromptFollowupRemove(ctx, p));

  registerMethod<PromptFollowupUpdateParams, Record<string, never>>(peer, "prompt/followup/update", (p) => handlePromptFollowupUpdate(ctx, p));

  registerMethod<PromptFollowupSendNowParams, { delivery: "steered" | "started" | "queued" | "rejected" | "missing" }>(peer, "prompt/followup/sendNow", (p) =>
    handlePromptFollowupSendNow(ctx, p),
  );

  registerMethod<PromptCancelParams, Record<string, never>>(peer, "prompt/cancel", (p) => handlePromptCancel(ctx, p));

  registerMethod<
    {
      sessionId: string;
      toolName: string;
      input?: unknown | undefined;
      reason?: string | undefined;
    },
    { explanation: string }
  >(peer, "permission/explain", (p) => handlePermissionExplain(ctx, p));

  registerMethod<PermissionRespondParams, Record<string, never>>(peer, "permission/respond", (p) => handlePermissionRespond(ctx, p));

  registerMethod<QuestionRespondParams, Record<string, never>>(peer, "question/respond", (p) => handleQuestionRespond(ctx, p));

  registerMethod<SessionForkParams, { sessionId: string }>(peer, "session/history/fork", (p) => handleSessionFork(ctx, p));

  registerMethod<{ sessionId: string }, { points: { index: number; text: string; id?: string | undefined }[] }>(peer, "session/history/forkPoints", (p) =>
    handleSessionForkPoints(ctx, p),
  );

  registerMethod<SessionBranchParams, { leaf?: string | undefined }>(peer, "session/history/branch", (p) => handleSessionBranch(ctx, p));

  registerMethod<
    SessionBranchTreeParams,
    {
      leaf?: string | undefined;
      nodes: Array<{
        id: string;
        parentId?: string | undefined;
        index: number;
        type: string;
        label: string;
        current: boolean;
      }>;
    }
  >(peer, "session/history/branchTree", (p) => handleSessionBranchTree(ctx, p));
}
