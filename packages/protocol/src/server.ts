/**
 * CodePilot headless protocol server: bridges `@codepilot/core`'s `Session`
 * onto JSON-RPC 2.0 NDJSON; one process serves many sessions.
 */

import type {
  AgentMode,
  CodepilotConfig,
  CustomSearchTemplate,
  ImageGenConfig,
  PermissionMode,
  ReasoningEffort,
  Session,
  WebSearchConfig, BudgetReport, CacheWasteReport, ConnectorListPage, InspectMcpServerResult, InstallMcpJsonResult, InstallSkillArchiveResult, PluginCapabilityReport, SaveSkillResult, SkillContent, SkillFileContent, SkillListPage, McpMarketLink, InstalledMcpServer, ProjectMcpServer, BranchNodeSummary, MarketplaceEntry, PermissionPresetName, ScheduledTask, SelectableModel, RedactedProviderPreset, ProviderTemplate, SearchEngineTemplate, McpSummary } from "@codepilot/core";
import {
  gcProjectArtifacts,
  type ProviderName,
  type RemoteGrant,
  redactProviderPreset,
  remoteGrantAllows,
  reapOrphanedBashProcesses,
  syncModelCostCatalog,
  syncModelReasoningCatalog,
} from "@codepilot/core";
import {
  ErrorCode,
  negotiateProtocolVersion,
  Peer,
  PROTOCOL_VERSION,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  RpcError,
  StdioTransport,
} from "./rpc.js";
import {
  assertInitialized,
  requireSession,
  type ServerContext,
} from "./server/context.js";
import {
  handleConfigDeleteProvider,
  handleConfigGet,
  handleConfigListRemoteModels,
  handleConfigSetActive,
  handleConfigSetImageGen,
  handleConfigSetOnboarded,
  handleConfigSetSandbox,
  handleConfigSetWebSearch,
  handleConfigUpsertProvider,
} from "./server/handlers/config.js";
import {
  handleCopilotAuthCancel,
  handleProviderLogout,
  handleCopilotAuthStart,
  handleDeviceAuthStart,
  handleDeviceAuthStatus,
  handleDeviceAuthCancel,
  handleCopilotAuthStatus,
} from "./server/handlers/copilotAuth.js";
import {
  handleGatewayGet,
  handleGatewaySet,
  handleGatewayStats,
  handleGatewayTokenCreate,
  handleGatewayTokenReveal,
  handleGatewayTokenRevoke,
} from "./server/handlers/gateway.js";
import {
  handleGitBranches,
  handleGitCheckout,
  handleGitCommit,
  handleGitCommitMessage,
  handleGitFetch,
  handleGitInit,
  handleGitPull,
  handleGitPush,
  handleGitStage,
  handleGitUnstage,
  handleWorkspaceGitDiff,
  handleWorkspaceGitStatus,
} from "./server/handlers/git.js";
import {
  handlePermissionRespond,
  handlePermissionsAdd,
  handlePermissionsList,
  handlePermissionsRemove,
  handleQuestionRespond,
  handleSessionArchive,
  handleSessionBranch,
  handleSessionBranchTree,
  handleSessionDescribeAgents,
  handleSessionDescribeHooks,
  handleSessionExport,
  handleSessionFork,
  handleSessionGetBudgetReport,
  handleSessionGetCacheWaste,
  handleSessionGetEndpoint,
  handleSessionGetSandboxStatus,
  handleSessionGoal,
  handleSessionHistory,
  handleSessionInvocationLedger,
  handleSessionSubagentInterrupt,
  handleSessionSubagentList,
  handleSessionSubagentWait,
  handleSessionList,
  handleSessionNew,
  handleSessionPin,
  handleSessionRename,
  handleSessionDelete,
  handleSessionRedo,
  handleSessionResume,
  handleSessionSetMode,
  handleSessionSetModel,
  handleSessionSetPermissionMode,
  handleSessionSetPreset,
  handleSessionSetReasoningEffort,
  handleSessionUndo,
  liveSessionOrThrow,
  handleSessionUserBash,
  handleSessionBranchNodes,
  handleSessionBranchFrom,
  handleSessionSetLabel,
  handleSessionProjectTrust,
  handleSessionSetProjectTrust,
  handleSessionAbortUserBash,
  handleSessionReload,
  handleSessionForkPoints,
} from "./server/handlers/session.js";
import {
  handleCommandsExpand,
  handleCommandsList,
  handleWorkspaceBrowse,
  handleWorkspaceComplete,
  handleWorkspaceList,
  handleWorkspacePickFolder,
  handleWorkspaceRead,
  handleWorkspaceResolve,
  handleWorkspaceSearch,
  handleWorkspaceStat,
  handleWorkspaceWatch,
  handleWorkspaceWrite,
} from "./server/handlers/workspace.js";
import { eventsSince, type LiveSession, liveSessions, createGoalDriver } from "./server/liveSessions.js";
import type { McpOauthState } from "./server/mcpOpenAuth.js";
import { METHOD_PARAM_SCHEMAS, SessionIdSchema } from "./server/wireTypes.js";
import type { GatewayStatsSummary } from "./gateway/stats.js";
import type { SandboxStatusWire } from "./server/sandboxWire.js";
import type { ConfigGetWireResult, CopilotAuthCancelWireResult, CopilotAuthStartWireResult, CopilotAuthStatusWireResult, McpRuntimeWireResult, SessionGetEndpointWireResult } from "./server/wireTypes.js";
import type { DeviceAuthSnapshot } from "./server/deviceOauth.js";
import type { GatewayGetResult } from "./server/handlers/gateway.js";
import type { TerminalShellsResult } from "./terminalHost.js";
import { listTerminalShells, TerminalHost } from "./terminalHost.js";

export { sliceHistoryBefore, sliceHistoryTail } from "./server/handlers/session.js";

import {
  handleCompletionCancel,
  handleInlineCompletion,
} from "./server/handlers/completion.js";
import {
  handleConnectorsInstall,
  handleConnectorsList,
  handleConnectorsSetEnabled,
  handleConnectorsUpdate,
  handleSkillsCreatorPrompt,
  handleSkillsGet,
  handleSkillsGetFile,
  handleSkillsInstall,
  handleSkillsInstallArchive,
  handleSkillsInstallSource,
  handleSkillsList,
  handleSkillsSave,
  handleSkillsSaveFile,
  handleSkillsSetEnabled,
} from "./server/handlers/connectors.js";
import {
  defaultCapabilities,
  handleInitialize,
  handleShutdown,
  teardown,
} from "./server/handlers/lifecycle.js";
import {
  handleMcpApproveProject,
  handleMcpInspect,
  handleMcpInstallJson,
  handleMcpList,
  handleMcpListProject,
  handleMcpMarkets,
  handleMcpOauthCancel,
  handleMcpOauthStart,
  handleMcpOauthStatus,
  handleMcpSetEnabled,
  handleMcpRuntime,
  handleMcpReconnect,
  handleMcpToggleLive, handleMcpExposureLive,
  handleMcpToolExposureLive,
  handleMcpSignoutLive,
} from "./server/handlers/mcp.js";
import {
  handlePluginsInspect,
  handlePluginsInstall,
  handlePluginsList,
  handlePluginsMarket,
  handlePluginsTrust,
  handlePluginsUninstall,
} from "./server/handlers/plugins.js";
import {
  handlePermissionExplain,
  handlePromptCancel,
  handlePromptFollowupRemove,
  handlePromptFollowupSendNow,
  handlePromptFollowupUpdate,
  handlePromptResume,
  handlePromptSend,
} from "./server/handlers/prompt.js";
import {
  handleRemotePairMint,
  handleRemotePairRedeem,
  handleRemoteRevokeAll,
} from "./server/handlers/remote.js";
import {
  handleScheduleAdd,
  handleScheduleList,
  handleScheduleRemove,
  handleScheduleUpdate,
} from "./server/handlers/schedule.js";
import {
  handleSystemLanIps,
  handleSystemUpdateApply,
  handleSystemUpdateCheck,
  handleWorkspaceInit,
} from "./server/handlers/system.js";

export type { ServerContext } from "./server/context.js";
export * from "./server/wireTypes.js";

import type {
  CommandsExpandParams,
  CommandsExpandResult,
  CommandsListParams,
  CommandsListResult,
  CompletionCancelParams,
  ConfigDeleteProviderParams,
  ConfigSetActiveParams,
  ConfigUpsertProviderParams,
  CopilotAuthStartParams,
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
  PermissionRespondParams,
  PermissionsAddResult,
  PermissionsEditParams,
  PermissionsListParams,
  PermissionsListResult,
  PermissionsRemoveResult,
  PromptCancelParams,
  PromptFollowupRemoveParams,
  PromptFollowupSendNowParams,
  PromptFollowupUpdateParams,
  PromptResumeParams,
  PromptResumeResult,
  PromptSendParams,
  PromptSendResult,
  QuestionRespondParams,
  SessionBranchParams,
  SessionBranchTreeParams,
  SessionForkParams,
  SessionHistoryParams,
  SessionEventsSinceParams,
  SessionEventsSinceResult,
  SessionHistoryResult,
  SessionInvocationLedgerParams,
  SessionInvocationLedgerResult,
  SessionSubagentControlParams,
  SessionSubagentInterruptResult,
  SessionSubagentListParams,
  SessionSubagentListResult,
  SessionSubagentWaitResult,
  SessionListResult,
  SessionNewParams,
  SessionResumeParams,
  SessionResumeResult,
  SessionSetModelParams,
  SessionSetModeParams,
  SessionSetReasoningEffortParams,
  SystemUpdateApplyResult,
  SystemUpdateCheckResult,
  WorkspaceBrowseParams,
  WorkspaceBrowseResult,
  WorkspaceCompleteParams,
  WorkspaceCompleteResult,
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
} from "./server/wireTypes.js";

// PROTOCOL_VERSION is defined in the dependency-free rpc module (so browser
// clients can import the same value); re-exported here (imported above) for
// existing `from "./server.js"` / barrel callers.
export {
  negotiateProtocolVersion,
  PROTOCOL_VERSION,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
};
/** All collaboration modes advertised by the server. */
import { registerSessionMethods } from "./server/sessionMethods.js";
import { canonicalMethod } from "./server/legacyAliases.js";
import { registerWorkspaceMethods } from "./server/workspaceMethods.js";
import { registerEcosystemMethods } from "./server/ecosystemMethods.js";
import { registerSystemMethods } from "./server/systemMethods.js";

export { SUPPORTED_MODES } from "./server/supportedModes.js";

/**
 * Wire up RPC handlers on an existing `Peer`. Exposed for tests; production
 * code uses {@link startServer}.
 */
export function registerServer(
  peer: Peer,
  opts: ServerOptions = {},
): ServerHandle {
  const baseCaps = opts.capabilities ?? defaultCapabilities();
  const ctx: ServerContext = {
    peer,
    sessions: new Map(),
    defaultCwd: opts.remoteGrant?.cwd ?? opts.defaultCwd ?? process.cwd(),
    defaultPermissionMode: opts.defaultPermissionMode ?? "ask",
    capabilities: opts.remoteGrant
      ? {
          ...baseCaps,
          remoteControl: true,
          workspacePick: false,
          config: false,
        }
      : baseCaps,
    clientCapabilities: {},
    initialized: false,
    sessionSubs: new Map(),
    goalDriver: createGoalDriver(peer),
    remoteGrant: opts.remoteGrant,
    ...(opts.lockIdentity ? { lockIdentity: opts.lockIdentity } : {}),
    terminals: new TerminalHost(),
    completionAborts: new Map(),
  };

  if (opts.remoteGrant) {
    const grant = opts.remoteGrant;
    const orig = peer.onRequest.bind(peer);
    peer.onRequest = (<P, R>(method: string, handler: (params: P) => R | Promise<R>): void => {
      orig(method, async (params: P) => {
        assertRemoteMethodAllowed(grant, canonicalMethod(method));
        return handler(params);
      });
    }) as typeof peer.onRequest;
    const origNotify = peer.onNotification.bind(peer);
    peer.onNotification = (<P>(method: string, handler: (params: P) => void | Promise<void>): void => {
      origNotify(method, async (params: P) => {
        assertRemoteMethodAllowed(grant, canonicalMethod(method));
        return handler(params);
      });
    }) as typeof peer.onNotification;
  }

  // Trust-boundary validation: handler params are typed at compile time only.
  // Check them against the wire schema when one is registered, and enforce the
  // sessionId file-name invariant — a clean InvalidParams here beats a throw
  // deep in the session layer (core re-validates at the path builders).
  {
    const orig = peer.onRequest.bind(peer);
    peer.onRequest = (<P, R>(method: string, handler: (params: P) => R | Promise<R>): void => {
      orig(method, async (params: P) => {
        // method is wire-arbitrary at this boundary; compile checking: typedRegister.ts
        const schema = METHOD_PARAM_SCHEMAS[canonicalMethod(method) as keyof typeof METHOD_PARAM_SCHEMAS];
        if (schema) {
          const parsed = schema.safeParse(params);
          if (!parsed.success) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              `invalid params for ${method}: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`,
            );
          }
          return handler(parsed.data as P);
        }
        const sid = (params as { sessionId?: unknown } | null | undefined)?.sessionId;
        if (typeof sid === "string" && !SessionIdSchema.safeParse(sid).success) {
          throw new RpcError(ErrorCode.InvalidParams, `invalid sessionId for ${method}`);
        }
        return handler(params);
      });
    }) as typeof peer.onRequest;
  }

  registerSessionMethods(peer, ctx);
  registerWorkspaceMethods(peer, ctx);
  registerEcosystemMethods(peer, ctx);
  registerSystemMethods(peer, ctx);

  peer.onRequest<InitializeParams, InitializeResult>("initialize", (p) =>
    handleInitialize(ctx, p),
  );
  // GitHub Copilot sign-in (RFC 8628 device flow). `start` returns the user code
  // immediately and finishes the token poll in the background; the UI polls
  // `-status` until it flips to `authorized` (token already persisted) or `error`.
  // Anchor (or unanchor) a prior message against compaction. Returns the
  // current set of pinned ids so the client can reflect the toggle.
  // Cancel is fire-and-forget: the client doesn't wait on it, it just wants the
  // superseded upstream call aborted. A notification keeps the client simple.
  // Project-sourced MCP servers (from a repo's `.codepilot/config.json` /
  // `.mcp.json`) are gated: they launch only after the user approves them,
  // since they can run an arbitrary command shipped with someone else's code.
  // Plugin marketplace + install (parallel to the mcp/* registry RPCs). The
  // market is the GitHub-hosted discovery entry point; install surfaces the
  // source via `describe` so a client can confirm before fetching code.
  // Inspect what a source WILL do before installing it: downloads to a temp
  // dir, reads the manifest, reports tools + side effects, discards the copy.
  // A client shows this so the user confirms before any plugin code lands/runs.
  // Approve a discovered plugin's current hooks / MCP servers / runtime. Project
  // plugins (shipped inside the opened repo) load none of those until approved.
  // Install a skill from a git URL, remote archive URL, or local path — the
  // same source vector as plugin install. The backend already supported this
  // (`installSkillFromSource`); this RPC exposes it so clients get a "paste a
  // repo/URL" path, not only connector-catalog + zip upload.
  peer.onRequest<{}, Record<string, never>>("shutdown", () =>
    handleShutdown(ctx),
  );

  // Interactive workspace terminal (PTY). Not available to remote QR grants
  // (method absent from REMOTE_METHOD_CAPS → denied).

  return {
    peer,
    close: () => peer.close(),
    dispose: () => teardown(ctx),
  };
}

export interface ServerOptions {
  defaultCwd?: string;
  defaultPermissionMode?: PermissionMode;
  capabilities?: InitializeResult["capabilities"];
  /**
   * Scoped phone remote-control grant. When set, privileged RPCs
   * (config, updates, workspace write, minting new QR, etc.) are denied.
   */
  remoteGrant?: RemoteGrant;
  /**
   * Identity recorded in each session's write-lease lock file so a second
   * opener can be redirected to attach here as a subscriber.
   */
  lockIdentity?: { host?: string; url?: string; token?: string };
}

/** Methods a scoped remote grant may call, keyed by required capability. */
const REMOTE_METHOD_CAPS: Record<string, RemoteGrant["caps"][number] | "any"> = {
  initialize: "any",
  shutdown: "any",
  "session/list": "follow",
  "session/search": "follow",
  "session/compaction/report": "follow",
  "session/compaction/countPrecise": "follow",
  "session/compaction/compact": "prompt",
  "session/compaction/clear": "prompt",
  "session/compaction/pinMessage": "prompt",
  "session/pin": "follow",
  "session/archive": "follow",
  "session/rename": "follow",
  "session/delete": "follow",
  "session/resume": "follow",
  "session/new": "follow",
  "session/modes/set": "follow",
  "session/models/set": "follow",
  "session/models/setReasoningEffort": "follow",
  "session/models/getEndpoint": "follow",
  "session/permissions/profile": "follow",
  "session/sandbox/status": "follow",
  "session/history/fork": "follow",
  "session/history/forkPoints": "follow",
  "session/history/branch": "follow",
  "session/history/branchTree": "follow",
  "config/get": "follow",
  "gateway/get": "follow",
  "gateway/stats": "follow",
  "workspace/list": "follow",
  "workspace/read": "follow",
  "workspace/resolve": "follow",
  "workspace/stat": "follow",
  "workspace/git-status": "follow",
  "workspace/git-diff": "follow",
  "git/branches": "follow",
  "workspace/browse": "follow",
  "workspace/search": "follow",
  "workspace/watch": "follow",
  "prompt/send": "prompt",
  "prompt/resume": "prompt",
  "prompt/cancel": "cancel",
  "prompt/followup/remove": "prompt",
  "prompt/followup/update": "prompt",
  "prompt/followup/sendNow": "prompt",
  "permission/explain": "follow",
  "permission/respond": "answer",
  "question/respond": "answer",
  "completion/cancel": "cancel",
};

export function assertRemoteMethodAllowed(grant: RemoteGrant, method: string): void {
  const need = REMOTE_METHOD_CAPS[method];
  if (need === undefined) {
    throw new RpcError(
      ErrorCode.InvalidRequest,
      `Remote grant does not allow method: ${method}`,
    );
  }
  if (need !== "any" && !remoteGrantAllows(grant, need)) {
    throw new RpcError(
      ErrorCode.InvalidRequest,
      `Remote grant missing capability: ${need}`,
    );
  }
}

/** True when any process-wide live session is mid-prompt (for idle scheduler). */
export function anyLiveSessionBusy(): boolean {
  for (const live of liveSessions.values()) {
    if (typeof live.session.turns.isBusy === "function" && live.session.turns.isBusy()) return true;
  }
  return false;
}

/**
 * Deliver a scheduled run as a follow-up into an existing session. Reuses a
 * live session if present; otherwise loads from disk, prompts, waits for the
 * turn, and releases.
 */
export async function deliverScheduledFollowup(
  sessionId: string,
  prompt: string,
  loadSession: (id: string) => Promise<{ session: SessionLike; dispose: () => Promise<void> } | null>,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const existing = liveSessions.get(sessionId)?.session as SessionLike | undefined;
    if (existing) {
      // Live session: prompt() starts the turn or queues it as a follow-up when
      // the session is busy. We do NOT wait here — the live session owns its own
      // turn lifecycle and the user is watching it.
      await existing.turns.prompt(prompt, undefined, undefined, { delivery: "queue" });
      return { ok: true };
    }
    const loaded = await loadSession(sessionId);
    if (!loaded) return { ok: false, error: `session not found: ${sessionId}` };
    try {
      await loaded.session.turns.prompt(prompt, undefined, undefined, { delivery: "queue" });
      const deadline = Date.now() + 30 * 60 * 1000;
      while (loaded.session.turns.isBusy() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
      }
      return { ok: true };
    } finally {
      await loaded.dispose().catch(() => {});
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The minimal Session surface the scheduler delivery path needs. */
interface SessionLike {
  turns: {
    prompt(text: string, images?: unknown, files?: unknown, opts?: { delivery?: "auto" | "queue" | "steer" }): Promise<unknown>;
    isBusy(): boolean;
  };
}

export interface ServerHandle {
  peer: Peer;
  close(): Promise<void>;
 /**
 * Release this connection's hold on sessions. Idle sessions with no holders
 * are disposed; busy sessions stay live for reconnect. `shutdown` force-
 * disposes even busy sessions.
 */
  dispose(): Promise<void>;
}

/**
 * Convenience: build a peer over `process.stdin/stdout` and wire up handlers.
 */
export async function startServer(
  opts: ServerOptions = {},
): Promise<ServerHandle> {
  // Once per calendar day: refresh the per-model reasoning + cost catalogs from
  // GitHub before serving, so the first model picker already shows current
  // tiers/prices. A failed fetch keeps the cached (or bundled) data.
  await syncModelReasoningCatalog().catch(() => undefined);
  await syncModelCostCatalog().catch(() => undefined);
  await reapOrphanedBashProcesses().catch(() => {});
  const transport = new StdioTransport();
  const peer = new Peer({ transport, debug: false });
  const handle = registerServer(peer, opts);
 // Swallow loop completion — peer lives until stdin closes.
  void handle.peer.loopDone.catch(() => {});
  return handle;
}