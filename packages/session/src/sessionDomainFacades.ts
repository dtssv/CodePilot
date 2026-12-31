import { branchFromImpl } from "@codepilot/context/branchSummary.js";
import { analyzeBudgetUsage } from "@codepilot/context/budgetStats.js";
import { analyzeCacheWaste } from "@codepilot/context/cacheStats.js";
import { cacheTtlMs } from "@codepilot/context/cacheWarmer.js";
import { visibleHistory } from "@codepilot/context/compaction.js";
import { sessionSetTitleImpl } from "@codepilot/context/sessionTitle.js";
import { summarizeSessionUsageWithTreeBudget } from "@codepilot/context/usageAccounting.js";
import type { Event } from "@codepilot/contracts/events.js";
import {
  addSavedPermissionRule as addSavedPermissionRuleImpl,
  getPermissionMode as getPermissionModeImpl,
  getPermissionProfile as getPermissionProfileImpl,
  getPermissionRules as getPermissionRulesImpl,
  isIgnoringPersistedAllows as isIgnoringPersistedAllowsImpl,
  listSavedPermissionRules as listSavedPermissionRulesImpl,
  removeSavedPermissionRule as removeSavedPermissionRuleImpl,
  setPermissionMode as setPermissionModeImpl,
  setPreset as setPresetImpl,
} from "@codepilot/permissions/sessionBind.js";
import {
  addDeliveryRoot as addDeliveryRootImpl,
  getDeliveryRoots as getDeliveryRootsImpl,
  getSandbox as getSandboxImpl,
  getSandboxStatus as getSandboxStatusImpl,
  setSandboxMode as setSandboxModeImpl,
} from "@codepilot/sandbox/sessionBind.js";
import { buildToolInvocationLedger } from "@codepilot/session-store/invocationLedger.js";
import { type BranchTree, buildBranchTree } from "@codepilot/session-store/treePath.js";
import { mergeLiveBackgroundSubagentJobs, projectBackgroundSubagentJobs } from "@codepilot/subagent/backgroundJobs.js";
import { describeSearchBackend } from "@codepilot/tools/webSearch.js";
import { projectTrustState, setProjectTrustImpl } from "@codepilot/trust/sessionBind.js";
import { sessionRunBrowserDirect } from "./browserDirect.js";
import {
  clearWorkingContext as clearWorkingContextImpl,
  pinMessage as pinMessageImpl,
  pinnedMessageIds as pinnedMessageIdsImpl,
  sessionCompact,
} from "./compactionBind.js";
import { contextReport as contextReportImpl, preciseContextCount as preciseContextCountImpl } from "./compactionMeasure.js";
import { bindPluginWatch } from "./pluginWatchBind.js";
import type { Session } from "./session.js";
import { getRuntime as getRuntimeImpl } from "./sessionAssembly.js";
import {
  clearTurnOverrides as clearTurnOverridesImpl,
  filterToolRegistry as filterToolRegistryImpl,
  getAgentMode as getAgentModeImpl,
  getConfig as getConfigImpl,
  getHostSurface as getHostSurfaceImpl,
  getModel as getModelImpl,
  getOutputStyle as getOutputStyleImpl,
  getProviderId as getProviderIdImpl,
  getReasoningEffort as getReasoningEffortImpl,
  getSystemPrompt as getSystemPromptImpl,
  getToolNames as getToolNamesImpl,
  getTurnOverrides as getTurnOverridesImpl,
  mergeProviders as mergeProvidersImpl,
  setAgentMode as setAgentModeImpl,
  setEndpoint as setEndpointImpl,
  setHostSurface as setHostSurfaceImpl,
  setModel as setModelImpl,
  setOutputStyle as setOutputStyleImpl,
  setProvider as setProviderImpl,
  setReasoningEffort as setReasoningEffortImpl,
  setTurnOverrides as setTurnOverridesImpl,
} from "./sessionConfig.js";
import type {
  SessionCompactionDomain,
  SessionFollowUpsDomain,
  SessionHistoryDomain,
  SessionIntrospectionDomain,
  SessionLifecycleDomain,
  SessionMetaDomain,
  SessionModelDomain,
  SessionModesDomain,
  SessionPermissionsDomain,
  SessionSandboxDomain,
  SessionSubagentsDomain,
  SessionTurnsDomain,
} from "./sessionDomains.js";
import {
  forkSession as forkSessionImpl,
  getRichSessionSummary as getRichSessionSummaryImpl,
  getSessionSummary as getSessionSummaryImpl,
} from "./sessionFork.js";
import { expandWritablePathWithPersist } from "./sessionHelpers.js";
import {
  editContext as editContextImpl,
  rewindConversation as rewindConversationImpl,
  rewindTargets as rewindTargetsImpl,
  sessionListSnapshots,
  sessionRedo,
  sessionRewind,
  sessionSetLabelImpl,
  sessionSnapshot,
  sessionUndo,
} from "./sessionHistory.js";
import {
  sessionCancelImpl,
  sessionDispose as sessionDisposeImpl,
  sessionInit as sessionInitImpl,
  sessionReloadImpl,
  sessionWaitUntilIdleImpl,
} from "./sessionLifecycle.js";
import { sessionPrompt as sessionPromptImpl } from "./sessionPrompt.js";
import {
  sessionCanResumeInterrupted as sessionCanResumeInterruptedImpl,
  sessionCanResumeLastTurn as sessionCanResumeLastTurnImpl,
  sessionResumeInterrupted as sessionResumeInterruptedImpl,
  sessionResumeLastTurn as sessionResumeLastTurnImpl,
} from "./sessionPromptResume.js";
import { sessionReloadFromDisk as sessionReloadFromDiskImpl } from "./sessionRehydrate.js";
import {
  clearFollowUps as clearFollowUpsImpl,
  enqueueFollowUp as enqueueFollowUpImpl,
  listFollowUps as listFollowUpsImpl,
  removeFollowUp as removeFollowUpImpl,
  sendFollowUpNow as sendFollowUpNowImpl,
  steer as steerMessage,
  updateFollowUp as updateFollowUpImpl,
} from "./sessionSteer.js";
import { bindSkillWatch } from "./skillWatchBind.js";
import { queueSystemCompletionWake as queueSystemCompletionWakeImpl } from "./systemNotices.js";
import { sessionRunUserBash } from "./userBash.js";

async function waitBackgroundSubagent(host: Session, sessionId: string) {
  const list = async () => mergeLiveBackgroundSubagentJobs(projectBackgroundSubagentJobs(visibleHistory(host.persisted)), host.backgroundSubagents.list());
  const existing = (await list()).find((job) => job.sessionId === sessionId);
  if (existing && existing.status !== "running") return existing;
  const meta = await host.backgroundSubagents.wait(sessionId);
  if (!meta) return undefined;
  return (await list()).find((job) => job.sessionId === sessionId);
}

async function emitGoalProgress(
  host: Session,
  info: {
    goalId?: string | undefined;
    objective?: string | undefined;
    round: number;
    status: "running" | "completed" | "blocked" | "round_limit";
    maxRounds?: number | undefined;
    maxStalls?: number | undefined;
    stalls?: number | undefined;
    progress?: boolean | undefined;
    reason?: string | undefined;
    blockedReason?: string | undefined;
  },
): Promise<void> {
  // Each round's prompt asks for a `goal` status call, so the off-wire tool
  // has to be on the wire before that round reaches the provider.
  if (info.status === "running") host.activateToolName("goal");
  const ev: Event = {
    type: "goal_progress",
    ...(info.goalId !== undefined ? { goalId: info.goalId } : {}),
    ...(info.objective !== undefined ? { objective: info.objective } : {}),
    round: info.round,
    status: info.status,
    ...(info.maxRounds !== undefined ? { maxRounds: info.maxRounds } : {}),
    ...(info.maxStalls !== undefined ? { maxStalls: info.maxStalls } : {}),
    ...(info.stalls !== undefined ? { stalls: info.stalls } : {}),
    ...(info.progress !== undefined ? { progress: info.progress } : {}),
    ...(info.reason !== undefined ? { reason: info.reason } : {}),
    ...(info.blockedReason !== undefined ? { blockedReason: info.blockedReason } : {}),
  };
  // Structured goal state belongs in the append-only JSONL, not only in live
  // notifications: reload and daemon restart replay from these events.
  host.appendEvent(ev);
  await host.persistEvent(ev).catch(() => undefined);
  host.notify(ev);
}

type SessionDomainFacades = {
  compaction: SessionCompactionDomain;
  models: SessionModelDomain;
  modes: SessionModesDomain;
  meta: SessionMetaDomain;
  history: SessionHistoryDomain;
  followups: SessionFollowUpsDomain;
  subagents: SessionSubagentsDomain;
  introspection: SessionIntrospectionDomain;
  lifecycle: SessionLifecycleDomain;
  turns: SessionTurnsDomain;
  permissions: SessionPermissionsDomain;
  sandbox: SessionSandboxDomain;
};

function createPermissionDomainFacades(host: Session): SessionPermissionsDomain {
  return {
    getPermissionMode: () => getPermissionModeImpl(host),
    getPermissionProfile: () => getPermissionProfileImpl(host),
    setPermissionMode: (m) => {
      const applied = setPermissionModeImpl(host, m);
      // Persist the switch so crash-time recovery can reconstruct the
      // effective approval posture — the live switch dies with the process,
      // and unattended-resume gating would read the looser configured default.
      void (async () => {
        const mode = await applied;
        const ev: Event = { type: "permission_mode", mode };
        host.appendEvent(ev);
        await host.persistEvent(ev).catch(() => undefined);
        host.notify(ev);
      })().catch(() => undefined);
      return applied;
    },
    getPermissionRules: () => getPermissionRulesImpl(host),
    isIgnoringPersistedAllows: () => isIgnoringPersistedAllowsImpl(host),
    listSavedPermissionRules: (sc) => listSavedPermissionRulesImpl(host, sc),
    addSavedPermissionRule: (r, e, sc) => addSavedPermissionRuleImpl(host, r, e, sc),
    removeSavedPermissionRule: (r, e, sc) => removeSavedPermissionRuleImpl(host, r, e, sc),
    setPreset: (n) => {
      const applied = setPresetImpl(host, n);
      // Same persistence contract as the bare mode switch — a preset is a
      // mode change plus a sandbox change, and recovery must see both
      // halves of the posture it implies.
      void (async () => {
        const out = await applied;
        const ev: Event = { type: "permission_mode", mode: out.permissionMode };
        host.appendEvent(ev);
        await host.persistEvent(ev).catch(() => undefined);
        host.notify(ev);
      })().catch(() => undefined);
      return applied;
    },
  };
}

type BranchTreeCacheEntry = {
  source: readonly Event[];
  length: number;
  last: Event | undefined;
  tree: BranchTree;
};

const branchTreeCache = new WeakMap<object, BranchTreeCacheEntry>();

/** Reuse the branch graph across repeated picker/tree RPCs until an event is
 * appended or the persisted log is replaced. */
function cachedBranchTree(host: { allPersisted: readonly Event[]; persisted: readonly Event[] }): BranchTree {
  const source = host.allPersisted.length > 0 ? host.allPersisted : host.persisted;
  const last = source[source.length - 1];
  const hit = branchTreeCache.get(host);
  if (hit && hit.source === source && hit.length === source.length && hit.last === last) return hit.tree;
  const tree = buildBranchTree(source);
  branchTreeCache.set(host, { source, length: source.length, last, tree });
  return tree;
}

export function createSessionDomainFacades(host: Session): SessionDomainFacades {
  return {
    compaction: {
      compact: (focus) => sessionCompact(host, focus),
      clearWorkingContext: (reason) => clearWorkingContextImpl(host, reason),
      pinMessage: (messageId, pinned) => pinMessageImpl(host, messageId, pinned),
      pinnedMessageIds: () => pinnedMessageIdsImpl(host),
      contextReport: async () => contextReportImpl(host),
      preciseContextCount: () => preciseContextCountImpl(host),
    },
    models: {
      getModel: () => getModelImpl(host),
      setModel: (model, providerId) => setModelImpl(host, model, providerId),
      getProviderId: () => getProviderIdImpl(host),
      setProvider: (providerId, model) => setProviderImpl(host, providerId, model),
      setEndpoint: (opts) => setEndpointImpl(host, opts),
      mergeProviders: (providers) => mergeProvidersImpl(host, providers),
      getReasoningEffort: () => getReasoningEffortImpl(host),
      setReasoningEffort: async (effort) => {
        setReasoningEffortImpl(host, effort);
      },
    },
    modes: {
      getAgentMode: () => getAgentModeImpl(host),
      setAgentMode: (mode) => setAgentModeImpl(host, mode),
      getOutputStyle: () => getOutputStyleImpl(host),
      setOutputStyle: (style) => setOutputStyleImpl(host, style),
    },
    meta: {
      getConfig: () => getConfigImpl(host),
      setTurnOverrides: (o) => setTurnOverridesImpl(host, o),
      clearTurnOverrides: () => clearTurnOverridesImpl(host),
      getTurnOverrides: () => getTurnOverridesImpl(host),
      getTitle: () => host.title,
      setTitle: (t) => sessionSetTitleImpl(host, t),
      getProjectTrust: () => projectTrustState(host),
      setProjectTrust: (t) => setProjectTrustImpl(host, t),
      setLabel: (n, l) => sessionSetLabelImpl(host, n, l),
    },
    history: {
      getEvents: () => host.events.slice(),
      getHistory: () => visibleHistory(host.persisted),
      getBranchTree: async () => cachedBranchTree(host),
      branchFrom: (n) => branchFromImpl(host, n),
      fork: (a, o) => forkSessionImpl(host, a, o),
      getLeafNodeId: () => host.treeLeafNodeId,
      undo: () => sessionUndo(host),
      undoDepth: () => host.undoState.undoDepth(),
      redo: () => sessionRedo(host),
      redoDepth: () => host.undoState.redoDepth(),
      rewind: (i) => sessionRewind(host, i),
      rewindConversation: (m, o) => rewindConversationImpl(host, m, o),
      rewindTargets: async () => rewindTargetsImpl(host),
      listSnapshots: () => sessionListSnapshots(host),
      snapshot: (l) => sessionSnapshot(host, l),
      editContext: (t, r, o) => editContextImpl(host, t, r, o),
      getSummary: () => getSessionSummaryImpl(host),
      getRichSummary: () => getRichSessionSummaryImpl(host),
    },
    followups: {
      listFollowUps: () => listFollowUpsImpl(host),
      enqueueFollowUp: (o) => enqueueFollowUpImpl(host, o),
      updateFollowUp: async (i, t) => updateFollowUpImpl(host, i, t),
      removeFollowUp: async (i) => removeFollowUpImpl(host, i),
      clearFollowUps: () => clearFollowUpsImpl(host),
      sendFollowUpNow: (i) => sendFollowUpNowImpl(host, i),
    },
    subagents: {
      listBackgroundSubagents: async () =>
        mergeLiveBackgroundSubagentJobs(projectBackgroundSubagentJobs(visibleHistory(host.persisted)), host.backgroundSubagents.list()),
      interruptBackgroundSubagent: async (s) => host.backgroundSubagents.interrupt(s),
      waitBackgroundSubagent: (s) => waitBackgroundSubagent(host, s),
    },
    introspection: {
      getUsage: () => summarizeSessionUsageWithTreeBudget(host.allPersisted.length > 0 ? host.allPersisted : host.persisted, host.model, host.treeCostLedger),
      getCacheWaste: () => analyzeCacheWaste(host.usageState.cacheTurns(), cacheTtlMs(host.model, host.config.promptCache?.ttl) ?? undefined),
      getBudgetReport: () => analyzeBudgetUsage(host.persisted),
      getToolInvocationLedger: () => buildToolInvocationLedger(host.persisted.length > 0 ? host.persisted : host.events),
      getMcpManager: () => host.mcp,
      getHookEngine: () => host.hooks,
      getRuntime: () => getRuntimeImpl(host),
      getRuntimeName: () => host.runtimeName ?? "default",
      getSystemPrompt: () => getSystemPromptImpl(host),
      getToolNames: () => getToolNamesImpl(host),
      filterToolRegistry: (a) => filterToolRegistryImpl(host, a),
      getStatusLineConfig: () => host.config.statusLine,
      getEnvironment: () => {
        const out: {
          model: string;
          providerId?: string | undefined;
          provider?: string | undefined;
          search: {
            backend: string;
            mode: "auto" | "explicit";
            keyed: boolean;
            engineId?: string | undefined;
          };
          profile: import("@codepilot/contracts/permissions.js").PermissionProfile;
        } = {
          model: host.model,
          search: describeSearchBackend(host.config.webSearch),
          profile: getPermissionProfileImpl(host),
        };
        const providerId = getProviderIdImpl(host);
        if (providerId !== undefined) out.providerId = providerId;
        if (host.config.provider !== undefined) out.provider = host.config.provider;
        return out;
      },
      getRateLimitSnapshot: () => host.usageState.rateLimit(),
      getTornTailRepairs: () => host.tornTailRepairs,
      getHostSurface: () => getHostSurfaceImpl(host),
      setHostSurface: (s) => setHostSurfaceImpl(host, s),
      emitGoalProgress: (i) => emitGoalProgress(host, i),
    },
    lifecycle: {
      init: async () => {
        await sessionInitImpl(host);
        // Plugin watch arms only after init completes: the trigger replays
        // the full reload pipeline, so every surface reload swaps must
        // already exist before the first file event can fire.
        const armWatch = (): void => {
          if (host.disposed) return;
          bindPluginWatch(host, {
            reload: () => sessionReloadImpl(host),
            waitUntilIdle: () => sessionWaitUntilIdleImpl(host),
          });
          bindSkillWatch(host);
        };
        if (host.deferMachinery) {
          void host.machineryReady.then(armWatch, armWatch);
        } else {
          armWatch();
        }
      },
      dispose: () => sessionDisposeImpl(host),
      cancel: () => sessionCancelImpl(host),
      isCancelling: () => host.cancelController?.signal.aborted === true,
      waitUntilIdle: () => sessionWaitUntilIdleImpl(host),
      resumeInterrupted: () => sessionResumeInterruptedImpl(host, host, host, host, host, host),
      canResumeInterrupted: () => sessionCanResumeInterruptedImpl(host),
      getInterruptedRecovery: () => host.interruptedRecovery,
      resumeLastTurn: () => sessionResumeLastTurnImpl(host, host, host, host, host, host),
      canResumeLastTurn: () => sessionCanResumeLastTurnImpl(host),
      reload: () => sessionReloadImpl(host),
      reloadFromDisk: () => sessionReloadFromDiskImpl(host),
    },
    turns: {
      prompt: (t, i, f, o) => sessionPromptImpl(host, host, host, host, host, host, t, i, f, o),
      steer: (t, o) => steerMessage(host, t, undefined, undefined, o),
      isBusy: () => host.cancelController !== null,
      lastStopReason: () => host.lastStopReason,
      runUserBash: (c, o) => sessionRunUserBash(host, c, o),
      runBrowserDirect: (line) => sessionRunBrowserDirect(host, line),
      queueSystemCompletionWake: () => queueSystemCompletionWakeImpl(host, host, host, host, host, host),
    },
    permissions: createPermissionDomainFacades(host),
    sandbox: {
      getSandbox: () => getSandboxImpl(host),
      setSandboxMode: (m) => setSandboxModeImpl(host, m),
      getSandboxStatus: () => getSandboxStatusImpl(host),
      addDeliveryRoot: (d) => addDeliveryRootImpl(host, d),
      getDeliveryRoots: () => getDeliveryRootsImpl(host),
      expandWritablePath: (d, o) => expandWritablePathWithPersist(host, d, o),
    },
  };
}
