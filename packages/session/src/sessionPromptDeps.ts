import type {
  PromptCapabilitiesSlice,
  PromptDomainsSlice,
  PromptMutationsSlice,
  PromptOperationsSlice,
  PromptSessionSlice,
  PromptStateSlice,
} from "./promptGroups.js";
// Turn execution wiring: assembly of the AgentDeps the agent loop runs with.
// Every closure here reads host.* state only — the steering drain, the
// streaming-persistence event sink, permission/usage callbacks — so the
// wiring is a pure function of (host, model, span) and the mega-function
// stays a readable pipeline. Comment-heavy regions (steering durability,
// transient-vs-persisted event policy, pre-image capture ordering) moved
// verbatim; they are the contract, not decoration.

import { resolve as pathResolve } from "node:path";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import { visibleHistory } from "@codepilot/context/compaction.js";
import type { Event } from "@codepilot/contracts/events.js";
import { collectInstructionLayers } from "@codepilot/memory/memory.js";
import { projectStatePath, scratchDir } from "@codepilot/platform/projectState.js";
import { applyNativeCompactionMechanismOverrides, providerNativeCompactionMechanisms } from "@codepilot/providers/activeProvider.js";
import { withProviderErrorTaxonomy } from "@codepilot/providers/errorTaxonomy.js";
import { lookupModelReasoning, wireForEntry } from "@codepilot/providers/modelReasoning.js";
import { buildResponsesInput } from "@codepilot/providers/openai.js";
import { readFileOrNull } from "@codepilot/session-store/snapshots.js";
import { reconstructGoalStates } from "@codepilot/subagent/goal.js";
import { attachJobCommandForDisplay } from "@codepilot/tools/bashJobs.js";
import { executeLeafTool } from "@codepilot/tools/executeLeaf.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import {
  lastSentPrefixForCacheAttribution,
  noteCompactionForCacheAttribution,
  noteSentPrefixForCacheAttribution,
  recordTurnForCacheAttribution,
} from "./cacheAttributionWire.js";
import { isReplayableSubagentInnerType, NON_MUTATING_TOOLS, persistAutoAcceptModeSuggestions, slimSubagentEvent } from "./sessionHelpers.js";
import { openWorkspaceTracker } from "./sessionHistory.js";
import { networkEgressControl } from "./sessionNetworkGrant.js";
import {
  claimSteeringItems,
  confirmSteeringConsumed as confirmSteeringConsumedItems,
  releaseSteeringClaims as releaseSteeringClaimItems,
} from "./sessionSteer.js";
import { emitCompactionDiagnostic } from "./compactionDiagnostics.js";
import { mediaTokenSaving } from "./mediaAccounting.js";
import { adoptNativeCompactionWindow, currentNativeCompactionWindow, nativeCompactionIdentity, nativeCompactionWindowEvent } from "./nativeCompaction.js";
import type { PromptSpan } from "./sessionTelemetry.js";
import { prepareCall } from "./sessionUtils.js";
import { consumePathTriggeredSkills } from "./skillPathTrigger.js";
import { pendingSystemNotices } from "./systemNotices.js";

export function assembleTurnDeps(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  pDomains: PromptDomainsSlice,
  effectiveModel: string,
  promptSpan: PromptSpan,
): AgentDeps {
  const turnConfig = { ...pState.config, model: effectiveModel };
  const providerCall = pState.providerOverride
    ? undefined
    : prepareCall(turnConfig, "primary", {
        resolveReasoningWire: (wireModel) => wireForEntry(lookupModelReasoning(wireModel)),
      });
  const nativeProvider = pState.providerOverride ?? providerCall!.adapter;
  const { nativeIdentity, nativeTrigger, nativeActive, nativeWindow } = resolveNativeCompactionConfig(pState, pCaps, nativeProvider, effectiveModel);
  const mediaLimits = resolveMediaLimits(nativeProvider, effectiveModel, pMut, pCaps, pCtx);
  return {
    provider: withProviderErrorTaxonomy(pState.providerOverride ?? providerCall!.adapter),
    ...(providerCall ? { providerCall } : {}),
    tools: pCaps.toolRegistry,
    advertisedToolNames: pCaps.advertisedToolNames,
    rememberAdvertisedToolNames: (names) => pMut.addAdvertisedToolNames(names),
    activatedToolNames: pCaps.activatedToolNames,
    activateToolName: (name) => pMut.activateToolName(name),
    deactivateToolName: (name) => pMut.deactivateToolName(name),
    artifacts: pCaps.artifacts,
    permissions: pCaps.permissionEngine,
    config: turnConfig,
    cwd: pCtx.cwd,
    sessionId: pCtx.id,
    systemPrompt: pState.systemPromptCache ?? undefined,
    promptCacheKey: pCtx.id,
    ...(pState.responseFormat ? { responseFormat: pState.responseFormat } : {}),
    ...(mediaLimits ? { mediaLimits } : {}),
    // Mid-turn precompute: after each step, start a background summary when
    // the transcript approaches the soft trigger so a long tool-heavy turn
    // can reuse it instead of blocking on a foreground compaction later.
    // The already-computed estimate rides along so the host avoids a second
    // full transcript scan per step and skips idle-timer churn mid-turn.
    ...(nativeActive
      ? {}
      : {
          onTokenEstimate: (estimate: { tokens: number; window: number }) => {
            if (pCtx.disposed || estimate.tokens <= 0) return;
            const bounds = pCtx.mediaBounds?.();
            // The agent-loop estimator sees raw media payloads; subtract the
            // request-wide bound saving here so a media-heavy session does not
            // start background summaries from an inflated hint.
            const tokens = bounds ? Math.max(0, estimate.tokens - mediaTokenSaving(pState.events, bounds)) : estimate.tokens;
            if (tokens <= 0) return;
            void pOps
              .precomputeCompaction({
                hint: { tokens, window: estimate.window },
                midTurn: true,
              })
              .catch(() => undefined);
          },
        }),
    ...buildNativeCompactionDeps({
      pState,
      pMut,
      pCaps,
      pCtx,
      effectiveModel,
      nativeProvider,
      nativeIdentity,
      nativeTrigger,
      nativeActive,
      nativeWindow,
    }),
    signal: pState.cancelController!.signal,
    agentMode: pState.mode,
    sandbox: pCaps.sandboxResolution,
    networkEgress: networkEgressControl(pCtx as never),
    resolveActiveGoalId: () => resolveActiveGoalId(pState, pCtx),
    expandSandboxWritable: (dir, opts) => pDomains.sandbox.expandWritablePath(dir, opts).then(() => undefined),
    deliveryRoots: [...pCaps.deliveryRoots],
    scratchDir: scratchDir(pCtx.cwd, pCtx.id),
    projectStateDir: projectStatePath(pCtx.cwd),
    addDeliveryRoot: (dir) => pDomains.sandbox.addDeliveryRoot(dir),
    hooks: pOps.hooks,
    diagnosticsProvider: pOps.diagnosticsProviderChain(),
    postWrite: pCaps.postWrite,
    redactText: redactSecrets,
    redactPatterns: pCaps.redactPatterns,
    toolResultReplay: pCaps.toolResultReplay,
    displayJobInput: attachJobCommandForDisplay,
    executeLeaf: executeLeafTool,
    persistedToolSurface: pCaps.persistedToolSurface,
    replacePersistedToolSurface: (names) => pMut.replacePersistedToolSurface(names),
    // Installed during runtime resolution above (a plugin runtime may set
    // it); undefined → agent.ts treats the transform as a no-op.
    contextTransform: pCaps.pluginState.contextTransform(),
    parentSpan: promptSpan,
    dedupCache: pCaps.dedupCache,
    fileObservations: pCaps.fileObservations,
    compactedDroppedPaths: { has: (p) => pCaps.compactionState.hasDroppedPath(p) },
    forgetCompactedDroppedPath: (p) => pCaps.compactionState.deleteDroppedPath(p),
    startupInstructionSources: async () => new Set((await collectInstructionLayers(pCtx.cwd)).map((layer) => layer.source)),
    consumeUnsurfacedSkills: async (absPath) => {
      const notice = consumePathTriggeredSkills(
        {
          id: pCtx.id,
          cwd: pCtx.cwd,
          discoveredSkills: pCaps.discoveredSkills,
        },
        absPath,
      );
      if (notice) {
        await pOps.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
      }
      return notice;
    },
    transcriptProjection:
      pState.forkedFrom?.fullHistory === true &&
      !pState.persisted.slice(pState.inheritedEventCount).some((e) => e.type === "compaction" && e.kind !== "micro-fold")
        ? "full-history-fork-raw"
        : "live",
    ...createSteeringDeps(pState, pCtx),
    ...createEventDeps(pState, pMut, pCaps, pCtx, pDomains),
    // Wrapped so an Always grant unlocks other in-flight permission
    // prompts the new rule now covers (pending-batch unlock).
    onPermissionRequest: pCaps.onPermissionRequest ? (req) => pCaps.onPermissionRequestWithBatch(req) : undefined,
    onModeSuggestionAlways: (scope) => {
      pMut.setAutoAcceptModeSuggestions(true);
      pCaps.permissionEngine.setAutoAcceptModeSuggestions(true);
      if (scope === "repo" || scope === "user") {
        void persistAutoAcceptModeSuggestions(scope, pCtx.cwd).catch(() => undefined);
      }
    },
    // Background classifier for `auto` permission mode. Built lazily and
    // reused; only consulted by agent-tools when the mode is `auto`.
    permissionClassifier: pCaps.getPermissionClassifier(),
    escalationClassifier: pCaps.getEscalationClassifier(),
    onAskUser: pCaps.onAskUser,
    onUsage: (u) => {
      // Record the turn for cache-waste attribution. A re-bill right after
      // a compaction/branch is expected (new content), so carry that flag.
      if ((u.input ?? 0) > 0) {
        pCaps.usageState.pushCacheTurn({
          at: Date.now(),
          model: pState.model,
          input: u.input ?? 0,
          cacheRead: u.cacheRead ?? 0,
          cacheWrite: u.cacheWrite ?? 0,
          contextChanged: pCaps.usageState.contextChanged(),
          ...(lastSentPrefixForCacheAttribution(pCtx) ? { sentPrefix: lastSentPrefixForCacheAttribution(pCtx)! } : {}),
        });
        pCaps.usageState.setContextChanged(false);
      }
    },
    onRateLimit: (info) => {
      pCaps.usageState.setRateLimit(info);
    },
    // Mid-run compaction: agent already detected pressure (local estimate
    // OR last provider inputTokens). Force — do not re-gate on the local
    // estimator, which under-counts vs gateway usage and can let requests
    // climb past the configured contextWindow.
    compactNow: async (opts) => {
      const before = pState.events;
      await pOps.maybeCompact({
        force: true,
        trigger: opts?.trigger ?? "mid-turn",
      });
      if (pState.events === before) return null;
      return pState.events.slice();
    },
    onWarmableRequest: (candidate) => pOps.scheduleCacheWarm(candidate),
    onWireRequestSent: (request) => {
      noteSentPrefixForCacheAttribution(pCtx, request);
    },
    lastProviderInputTokens: pCaps.usageState.lastInputTokens(),
  };
}

function resolveNativeCompactionConfig(
  pState: PromptStateSlice,
  pCaps: PromptCapabilitiesSlice,
  nativeProvider: NonNullable<Parameters<typeof providerNativeCompactionMechanisms>[0]>,
  effectiveModel: string,
): {
  nativeIdentity: string;
  nativeTrigger: boolean;
  nativeActive: boolean;
  nativeWindow: ReturnType<typeof currentNativeCompactionWindow>;
} {
  const configured = pState.config.nativeCompaction === true;
  const nativeIdentity = configured
    ? nativeCompactionIdentity({ config: pState.config, model: effectiveModel, providerOverride: pState.providerOverride })
    : "";
  const mechanisms = configured
    ? applyNativeCompactionMechanismOverrides(providerNativeCompactionMechanisms(nativeProvider), pState.config.nativeCompactionMechanisms)
    : { trigger: false, endpoint: false };
  if (mechanisms.trigger && pCaps.compactionState.nativeMechanismDisabled(nativeIdentity, "trigger")) {
    mechanisms.trigger = false;
  }
  if (mechanisms.endpoint && pCaps.compactionState.nativeMechanismDisabled(nativeIdentity, "endpoint")) {
    mechanisms.endpoint = false;
  }
  const nativeTrigger = mechanisms.trigger;
  const nativeActive = nativeTrigger || mechanisms.endpoint;
  const nativeWindow = nativeActive ? currentNativeCompactionWindow(pCaps.compactionState, nativeIdentity) : undefined;
  return { nativeIdentity, nativeTrigger, nativeActive, nativeWindow };
}

function resolveMediaLimits(
  nativeProvider: NonNullable<Parameters<typeof providerNativeCompactionMechanisms>[0]>,
  effectiveModel: string,
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pCtx: PromptSessionSlice,
): AgentDeps["mediaLimits"] {
  let mediaEndpoint = "";
  try {
    const described = nativeProvider.describeConfiguration?.();
    if (described && typeof described.baseURL === "string") mediaEndpoint = described.baseURL;
  } catch {
    /* route key degrades to provider + model */
  }
  const mediaRouteKey = `${nativeProvider.name}|${effectiveModel}|${mediaEndpoint}`;
  pMut.setMediaRouteKey(mediaRouteKey);
  return pCaps.mediaLimits
    ? {
        bounds: () => pCaps.mediaLimits.bounds(pCtx.id, mediaRouteKey),
        recordCountFailure: (message: string, sent: import("@codepilot/contracts/provider.js").MediaCounts) =>
          pCaps.mediaLimits.recordCountFailure(pCtx.id, mediaRouteKey, message, sent),
        recordPayloadFailure: (sentBytes: number) => pCaps.mediaLimits.recordPayloadFailure(pCtx.id, mediaRouteKey, sentBytes),
      }
    : undefined;
}

function buildNativeCompactionDeps(args: {
  pState: PromptStateSlice;
  pMut: PromptMutationsSlice;
  pCaps: PromptCapabilitiesSlice;
  pCtx: PromptSessionSlice;
  effectiveModel: string;
  nativeProvider: NonNullable<Parameters<typeof providerNativeCompactionMechanisms>[0]>;
  nativeIdentity: string;
  nativeTrigger: boolean;
  nativeActive: boolean;
  nativeWindow: ReturnType<typeof currentNativeCompactionWindow>;
}): Pick<AgentDeps, "nativeCompaction" | "contextManagement" | "nativePrefix" | "onNativeCompactionTriggerRejected" | "onNativeCompaction"> | object {
  const { pState, pMut, pCaps, pCtx, effectiveModel, nativeProvider, nativeIdentity, nativeTrigger, nativeActive, nativeWindow } = args;
  if (!nativeActive) return {};
  return {
    nativeCompaction: true,
    ...(nativeTrigger ? { contextManagement: { type: "compaction" as const } } : {}),
    ...(nativeWindow ? { nativePrefix: { coversMessages: nativeWindow.coversMessages, items: nativeWindow.items } } : {}),
    onNativeCompactionTriggerRejected: (message: string) => {
      if (!nativeIdentity) return;
      const wasDisabled = pCaps.compactionState.nativeMechanismDisabled(nativeIdentity, "trigger");
      pCaps.compactionState.disableNativeMechanism(nativeIdentity, "trigger");
      if (wasDisabled) return;
      emitCompactionDiagnostic(
        {
          events: pState.events,
          appendEvent: (e) => pMut.appendEvent(e),
          notify: (e) => pCtx.notify(e),
          persistEvent: (e) => pCtx.persistEvent(e),
        },
        {
          trigger: "native",
          phase: "adoption",
          implementation: "provider-native",
          reason: `provider rejected context_management; disabling native compaction trigger for this route: ${message}`,
          cachePreserved: true,
        },
      );
    },
    onNativeCompaction: (
      item: Record<string, unknown>,
      coverage: number,
      retainedUserMessages?: import("@codepilot/contracts/chatProvider.js").ProviderMessage[],
    ) => {
      const retainedItems = retainedUserMessages && retainedUserMessages.length > 0 ? buildResponsesInput(retainedUserMessages) : [];
      const result = adoptNativeCompactionWindow(pCaps.compactionState, item, coverage, nativeIdentity, retainedItems);
      if (result.ok) {
        const persisted = nativeCompactionWindowEvent({
          window: result.window,
          identity: nativeIdentity,
          model: effectiveModel,
          provider: nativeProvider.name,
        });
        pMut.appendEvent(persisted);
        void pCtx.persistEvent(persisted).catch(() => undefined);
        pCtx.notify(persisted);
        // The prefix changed on the next request; the current request's
        // reported usage measured the pre-compaction prompt and must not
        // anchor the following turn's estimate.
        pCaps.usageState.markContextChanged();
        pCaps.usageState.markNativeAdoption();
      }
      emitCompactionDiagnostic(
        {
          events: pState.events,
          appendEvent: (e) => pMut.appendEvent(e),
          notify: (e) => pCtx.notify(e),
          persistEvent: (e) => pCtx.persistEvent(e),
        },
        {
          trigger: "native",
          phase: "adoption",
          implementation: "provider-native",
          reason: result.ok
            ? `provider-native compaction window adopted for ${coverage} sent message(s)`
            : result.reason === "invalid-coverage"
              ? "provider-native compaction window had invalid coverage; adoption skipped"
              : "provider-native compaction item lacked an opaque payload; adoption skipped",
          cachePreserved: true,
        },
      );
    },
  };
}

/** Resolve the persistent id of the active goal loop from durable goal state
 * first (so resumed sessions keep the original id across replay), falling back
 * to the id assigned in-memory when the host accepted the latest request. */
function resolveActiveGoalId(pState: PromptStateSlice, pCtx: PromptSessionSlice): string | undefined {
  const latest = reconstructGoalStates(pState.persisted).at(-1);
  if (latest?.status === "running") return latest.goalId;
  if (pCtx.activeGoalId && (!latest || latest.goalId !== pCtx.activeGoalId)) return pCtx.activeGoalId;
  return undefined;
}

function createSteeringDeps(
  pState: PromptStateSlice,
  pCtx: PromptSessionSlice,
): Pick<AgentDeps, "drainSteering" | "confirmSteeringConsumed" | "releaseSteeringClaims" | "peekSteering" | "getSteerSignal"> {
  return {
    drainSteering: (opts) => {
      const scope = opts?.scope ?? "all";
      // Durable system notices live in the authoritative event log, not the
      // volatile steering queue. They repeat until a successful provider
      // request carries their ids as a delivery receipt.
      const durableSystem = pendingSystemNotices(visibleHistory(pState.persisted)).map((notice) => ({
        id: notice.id,
        source: "system" as const,
        text: notice.text,
        durable: true,
        delivery: "steer" as const,
      }));
      // Any drain that consumes user steers rotates the steer controller so
      // the next provider request starts with a fresh (un-aborted) signal.
      const rotate = (): void => {
        pCtx.inbox.rotateSteerIfAborted();
      };
      if (scope === "all") {
        const q = pCtx.inbox.takeSteeringScope("all");
        claimSteeringItems(pCtx, q);
        rotate();
        pCtx.persistInbox();
        return [...durableSystem, ...q];
      }
      // scope === "steer": take steer-delivery items + all system notices;
      // leave followup items queued for the next top-level turn.
      const take = pCtx.inbox.takeSteeringScope("steer");
      claimSteeringItems(pCtx, take);
      rotate();
      pCtx.persistInbox();
      return [...durableSystem, ...take];
    },
    confirmSteeringConsumed: (ids) => confirmSteeringConsumedItems(pCtx, ids),
    releaseSteeringClaims: (ids) => releaseSteeringClaimItems(pCtx, ids),
    peekSteering: (() => {
      // Tool scheduling can ask this predicate repeatedly. Pending-notice
      // scanning is transcript-linear, so memoize on the exact append-only
      // persisted-log state observed inside this run; branch movement replaces
      // the array and new events increase length, both invalidating the cache.
      // visibleHistory (not the compacted live transcript) is the correct
      // source: a summary compaction must not erase delivery evidence.
      let scannedEvents: readonly Event[] | null = null;
      let scannedLength = -1;
      let scannedLast: Event | undefined;
      let scannedPending = false;
      const hasPendingDurableSystemNotice = () => {
        const events = pState.persisted;
        const last = events[events.length - 1];
        if (events === scannedEvents && events.length === scannedLength && last === scannedLast) {
          return scannedPending;
        }
        scannedEvents = events;
        scannedLength = events.length;
        scannedLast = last;
        scannedPending = pendingSystemNotices(visibleHistory(events)).length > 0;
        return scannedPending;
      };
      return () => pCtx.inbox.hasPendingSteer() || hasPendingDurableSystemNotice();
    })(),
    getSteerSignal: () => pCtx.inbox.steerSignal(),
  };
}

function createEventDeps(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pCtx: PromptSessionSlice,
  pDomains: PromptDomainsSlice,
): Pick<AgentDeps, "onClaimProgress" | "onEvent"> {
  return {
    onClaimProgress: async ({ phase }) => {
      let lastClaim: Extract<Event, { type: "status" }>["claim"] | undefined;
      for (const e of pState.events) {
        if (e.type === "status" && e.claim) lastClaim = e.claim;
      }
      if (!lastClaim) return;
      const ev: Event = {
        type: "status",
        status: "running",
        claim: {
          ...lastClaim,
          phase,
          lastSeq: pState.events.length,
        },
      };
      pMut.appendEvent(ev);
      await pCtx.persistEvent(ev).catch(() => undefined);
      pCtx.notify(ev);
    },
    onEvent: async (e) => {
      // `tool_started` is awaited right before execution, so the base tree
      // still reflects the pre-tool state.
      if (e.type === "tool_started" && pCtx.undoState.treePending() && !NON_MUTATING_TOOLS.has(e.name)) {
        pCtx.undoState.markTreeCaptured();
        const tracker = await openWorkspaceTracker(pCtx as typeof pCtx & import("./sessionHistory.js").HistoryHost);
        pCtx.undoState.setBaseTree(tracker ? await tracker.capture() : null);
      }
      if (e.type === "tool_started") {
        for (const p of pCtx.undoState.pendingWrites(e.toolCallId)) {
          const abs = pathResolve(pCtx.cwd, p);
          if (pCtx.undoState.hasPreImage(abs)) continue;
          pCtx.undoState.setPreImage(abs, await readFileOrNull(abs).catch(() => null));
        }
        pCtx.undoState.clearPendingWrites(e.toolCallId);
      }
      if (
        e.type === "retry" ||
        e.type === "activity" ||
        e.type === "policy_verdict" ||
        e.type === "edit_delta" ||
        e.type === "bash_output" ||
        e.type === "plugin_ui" ||
        e.type === "turn_budget"
      ) {
        // `turn_budget` arrives through the run's aux channel (live budget status
        // for the UI) — replaying it only resurrects a stale gauge, and at one
        // event per step it was a fifth of real session files.
        // Transient UI notice — never part of the transcript. `edit_delta`
        // is live edit progress; the tool_result holds the final outcome.
        pCtx.notify(e);
        return;
      }
      // Stream deltas are for live UI only. Persisting every 1–2 char
      // fragment balloons ~/.codepilot/sessions/*.jsonl (90%+ of events
      // in real runs) and inflates token estimates; the final `message`
      // event already holds the complete text / tool_use blocks.
      if (e.type === "message_delta") {
        pCtx.notify(e);
        return;
      }
      if (e.type === "subagent") {
        const inner = e.event?.type;
        // Persist usage so sub-agent token totals survive resume and can
        // be shown separately from the parent until rollup.
        const replayable = isReplayableSubagentInnerType(inner);
        if (!replayable) {
          pCtx.notify(e);
          return;
        }
        e = slimSubagentEvent(e);
      }
      pMut.appendEvent(e);
      await pCtx.persistEvent(e);
      pCtx.notify(e);
      if (e.type === "compaction") {
        noteCompactionForCacheAttribution(pCtx);
      }
      if (e.type === "usage" && !e.rollup && !e.auxiliary && typeof e.usage?.input === "number" && e.usage.input > 0) {
        // Cache-miss attribution: feed the completed turn into the
        // per-session tracker; an attributed miss becomes a durable notice
        // so post-hoc debugging can always answer why the cache collapsed.
        {
          const outcome = recordTurnForCacheAttribution(pCtx, {
            usage: e.usage,
            providerKey: `${pState.config.provider ?? ""}/${pState.config.model ?? ""}`,
          });
          if (outcome.miss) {
            const notice: Event = {
              type: "system_notice",
              id: `cachemiss-${Date.now()}`,
              kind: "cache_miss_attributed",
              text: `prompt cache miss attributed: ${outcome.cause} — ${outcome.detail}`,
              ts: Date.now(),
            } as Event;
            pMut.appendEvent(notice);
            await pCtx.persistEvent(notice);
            pCtx.notify(notice);
          }
        }
        if (pCaps.usageState.consumeNativeAdoption()) {
          // This response adopted a provider-native compaction window; its
          // usage measured the prompt before the opaque replacement, so leave
          // the estimate to rebuild from the effective wire view.
          pCaps.usageState.setLastInputTokens(0);
          pCaps.usageState.setAnchor(null);
          pCaps.usageState.setContextChanged(true);
        } else {
          // Window utilization measures the WHOLE prompt, not the full-price
          // lane: `input` excludes cache traffic by the UsageInfo invariant,
          // so in a warm-cache session it collapses to the new-token delta
          // while the cached bulk still occupies the window (the gauge then
          // reads ~1% of a nearly full window). `promptTokens` is the
          // contract-reserved measurement; the lane sum is the equivalent
          // fallback since normalized lanes never overlap.
          const promptTotal = e.usage.promptTokens ?? e.usage.input + (e.usage.cacheRead ?? 0) + (e.usage.cacheWrite ?? 0);
          pCaps.usageState.setLastInputTokens(promptTotal);
          // Anchor the hybrid context estimate to this measurement: the
          // provider tokenised everything in the log up to now, so the event
          // count here is the boundary past which later events are estimated.
          const anchorBounds = pCtx.mediaBounds?.();
          pCaps.usageState.setAnchor({
            input: promptTotal,
            eventCount: pState.events.length,
            mediaSaving: anchorBounds ? mediaTokenSaving(pState.events, anchorBounds) : 0,
          });
        }
      }
      // plan_done approval: leave plan mode. Land in `agent` so the
      // approved plan can be executed — UNLESS the user entered plan mode
      // from `chat` (they wanted answers + a plan, not autonomous edits),
      // in which case restore `chat` and let them opt into agent mode.
      if (e.type === "mode_request") {
        // A suggest_mode acceptance may carry "remember" → auto-accept
        // future suggestions this session (the "Always switch" choice), and
        // persist the preference to the matching config so it survives a restart.
        if (e.rememberAuto) {
          pMut.setAutoAcceptModeSuggestions(true);
          pCaps.permissionEngine.setAutoAcceptModeSuggestions(true);
          const scope = e.rememberAutoScope ?? "user";
          if (scope === "repo" || scope === "user") {
            void persistAutoAcceptModeSuggestions(scope, pCtx.cwd).catch(() => undefined);
          }
        }
        const target = e.mode === "agent" && pState.prePlanMode === "chat" ? "chat" : e.mode;
        await pDomains.modes.setAgentMode(target);
      }
      // Track files touched by write/edit/apply_patch/notebook_edit for snapshot
      // rewind.
      if (e.type === "tool_call") {
        const t = e as {
          type: "tool_call";
          id: string;
          name: string;
          input: unknown;
        };
        if (t.name === "write_file" || t.name === "edit_file" || t.name === "apply_patch" || t.name === "notebook_edit") {
          const inp = t.input as Record<string, unknown> | undefined;
          const paths: string[] = [];
          // notebook_edit names its target `notebook_path`; the others `path`.
          const path = t.name === "notebook_edit" ? inp?.notebook_path : inp?.path;
          if (typeof path === "string") paths.push(path);
          // apply_patch may touch multiple files — parse is expensive, so
          // we rely on the patch's own `*** Add/Delete/Update File:` / `*** Move to:` lines.
          if (t.name === "apply_patch" && typeof inp?.patch === "string") {
            for (const m of (inp.patch as string).matchAll(/\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)/g)) {
              paths.push(m[1]!.trim());
            }
          }
          for (const p of paths) pCtx.undoState.addTouched(p);
          if (paths.length > 0) {
            pCtx.undoState.setPendingWrites(t.id, paths);
            // Capture pre-images here (not only on tool_started). The
            // scheduler may early-start exclusives as soon as admit runs;
            // registering paths without bytes still races if a later
            // refactor admits before this handler finishes.
            for (const p of paths) {
              const abs = pathResolve(pCtx.cwd, p);
              if (pCtx.undoState.hasPreImage(abs)) continue;
              pCtx.undoState.setPreImage(abs, await readFileOrNull(abs).catch(() => null));
            }
          }
        }
      }
    },
  };
}
